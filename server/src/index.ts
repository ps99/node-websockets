import 'dotenv/config';
import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes } from 'crypto';
import type {
  User,
  Game,
  Player,
  WSMessage,
  RegData,
  CreateGameData,
  JoinGameData,
  StartGameData,
  AnswerData,
} from './types.js';

const PORT = Number.parseInt(process.env.PORT ?? '3000', 10);
const HOST = process.env.HOST ?? '0.0.0.0';

const wss = new WebSocketServer({ host: HOST, port: PORT });

const users = new Map<string, User>();
const games = new Map<string, Game>();
const wsToUser = new Map<WebSocket, string>();
const userToGame = new Map<string, string>();

let userCounter = 0;

function send(ws: WebSocket, type: string, data: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, data, id: 0 }));
  }
}

function broadcast(game: Game, type: string, data: unknown): void {
  const host = findUserByIndex(game.hostId);
  if (host?.ws) send(host.ws, type, data);

  for (const player of game.players) {
    if (player.ws && player.ws.readyState === WebSocket.OPEN) {
      send(player.ws, type, data);
    }
  }
}

function generateCode(): string {
  return randomBytes(3).toString('hex').toUpperCase().slice(0, 6);
}

function generateId(): string {
  return randomBytes(8).toString('hex');
}

function findUserByIndex(index: string): User | undefined {
  for (const user of users.values()) {
    if (user.index === index) return user;
  }
  return undefined;
}

function findGameByCode(code: string): Game | undefined {
  for (const game of games.values()) {
    if (game.code === code) return game;
  }
  return undefined;
}

function getPlayersData(game: Game): { name: string; index: string; score: number }[] {
  return game.players.map((p) => ({ name: p.name, index: p.index, score: p.score }));
}

function isValidQuestion(question: CreateGameData['questions'][number]): boolean {
  return (
    typeof question.text === 'string' &&
    question.text.trim().length > 0 &&
    Array.isArray(question.options) &&
    question.options.length === 4 &&
    question.options.every((option) => typeof option === 'string' && option.trim().length > 0) &&
    Number.isInteger(question.correctIndex) &&
    question.correctIndex >= 0 &&
    question.correctIndex <= 3 &&
    Number.isFinite(question.timeLimitSec) &&
    question.timeLimitSec > 0
  );
}

function finishGameBecauseHostLeft(game: Game): void {
  if (game.questionTimer) {
    clearTimeout(game.questionTimer);
    game.questionTimer = undefined;
  }

  game.status = 'finished';

  for (const player of game.players) {
    userToGame.delete(player.index);
  }

  broadcast(game, 'error', { message: 'Host disconnected. Game was closed.' });
}

function sendQuestion(game: Game): void {
  const q = game.questions[game.currentQuestion];
  const data = {
    questionNumber: game.currentQuestion + 1,
    totalQuestions: game.questions.length,
    text: q.text,
    options: q.options,
    timeLimitSec: q.timeLimitSec,
  };
  broadcast(game, 'question', data);
  game.questionStartTime = Date.now();
  game.playerAnswers = new Map();

  for (const p of game.players) {
    p.hasAnswered = false;
    p.answeredCorrectly = false;
    p.answerTime = undefined;
  }

  game.questionTimer = setTimeout(() => {
    endQuestion(game);
  }, q.timeLimitSec * 1000);
}

function endQuestion(game: Game): void {
  if (game.questionTimer) {
    clearTimeout(game.questionTimer);
    game.questionTimer = undefined;
  }

  const q = game.questions[game.currentQuestion];
  const basePoints = 1000;

  const playerResults = game.players.map((p) => {
    const answer = game.playerAnswers.get(p.index);
    const answered = !!answer;
    const correct = answered && answer.answerIndex === q.correctIndex;

    let pointsEarned = 0;
    if (correct && game.questionStartTime) {
      const elapsed = (answer.timestamp - game.questionStartTime) / 1000;
      const timeRemaining = Math.max(0, q.timeLimitSec - elapsed);
      pointsEarned = Math.round(basePoints * (timeRemaining / q.timeLimitSec));
    }

    p.score += pointsEarned;

    return {
      name: p.name,
      answered,
      correct,
      pointsEarned,
      totalScore: p.score,
    };
  });

  broadcast(game, 'question_result', {
    questionIndex: game.currentQuestion,
    correctIndex: q.correctIndex,
    playerResults,
  });

  if (game.currentQuestion + 1 < game.questions.length) {
    game.currentQuestion++;
    setTimeout(() => {
      if (game.status === 'in_progress') {
        sendQuestion(game);
      }
    }, 3000);
  } else {
    game.status = 'finished';

    const sorted = [...game.players].sort((a, b) => b.score - a.score);
    const scoreboard = sorted.map((p, i) => ({
      name: p.name,
      score: p.score,
      rank: i + 1,
    }));

    setTimeout(() => {
      broadcast(game, 'game_finished', { scoreboard });
    }, 3000);
  }
}

function checkAllAnswered(game: Game): void {
  const allAnswered = game.players.every((p) => p.hasAnswered);
  if (allAnswered) {
    endQuestion(game);
  }
}

function handleReg(ws: WebSocket, data: RegData): void {
  const { name, password } = data;

  if (!name || !password) {
    send(ws, 'reg', { name: name || '', index: '', error: true, errorText: 'Name and password are required' });
    return;
  }

  const existing = users.get(name);
  if (existing) {
    if (existing.password !== password) {
      send(ws, 'reg', { name, index: '', error: true, errorText: 'Wrong password' });
      return;
    }
    existing.ws = ws;
    wsToUser.set(ws, existing.index);
    send(ws, 'reg', { name, index: existing.index, error: false, errorText: '' });
    return;
  }

  const index = String(userCounter++);
  const user: User = { name, password, index, ws };
  users.set(name, user);
  wsToUser.set(ws, index);
  send(ws, 'reg', { name, index, error: false, errorText: '' });
}

function handleCreateGame(ws: WebSocket, data: CreateGameData): void {
  const userId = wsToUser.get(ws);
  if (!userId) {
    send(ws, 'error', { message: 'Not authenticated' });
    return;
  }

  if (!data.questions || !Array.isArray(data.questions) || data.questions.length === 0) {
    send(ws, 'error', { message: 'Questions are required' });
    return;
  }

  for (const q of data.questions) {
    if (!isValidQuestion(q)) {
      send(ws, 'error', { message: 'Invalid question format' });
      return;
    }
  }

  const id = generateId();
  let code = generateCode();
  while (findGameByCode(code)) {
    code = generateCode();
  }

  const game: Game = {
    id,
    code,
    hostId: userId,
    questions: data.questions,
    players: [],
    currentQuestion: -1,
    status: 'waiting',
    playerAnswers: new Map(),
  };

  games.set(id, game);
  userToGame.set(userId, id);

  send(ws, 'game_created', { gameId: id, code });
}

function handleJoinGame(ws: WebSocket, data: JoinGameData): void {
  const userId = wsToUser.get(ws);
  if (!userId) {
    send(ws, 'error', { message: 'Not authenticated' });
    return;
  }

  const game = findGameByCode(data.code);
  if (!game) {
    send(ws, 'error', { message: 'Game not found' });
    return;
  }

  if (game.status !== 'waiting') {
    send(ws, 'error', { message: 'Game already started' });
    return;
  }

  const user = findUserByIndex(userId);
  if (!user) {
    send(ws, 'error', { message: 'User not found' });
    return;
  }

  if (game.players.some((p) => p.index === userId)) {
    send(ws, 'error', { message: 'Already in this game' });
    return;
  }

  const player: Player = {
    name: user.name,
    index: userId,
    score: 0,
    ws,
    hasAnswered: false,
    answeredCorrectly: false,
  };

  game.players.push(player);
  userToGame.set(userId, game.id);

  send(ws, 'game_joined', { gameId: game.id });

  broadcast(game, 'player_joined', {
    playerName: user.name,
    playerCount: game.players.length,
  });

  broadcast(game, 'update_players', getPlayersData(game));
}

function handleStartGame(ws: WebSocket, data: StartGameData): void {
  const userId = wsToUser.get(ws);
  if (!userId) {
    send(ws, 'error', { message: 'Not authenticated' });
    return;
  }

  const game = games.get(data.gameId);
  if (!game) {
    send(ws, 'error', { message: 'Game not found' });
    return;
  }

  if (game.hostId !== userId) {
    send(ws, 'error', { message: 'Only host can start the game' });
    return;
  }

  if (game.status !== 'waiting') {
    send(ws, 'error', { message: 'Game already started' });
    return;
  }

  game.status = 'in_progress';
  game.currentQuestion = 0;
  sendQuestion(game);
}

function handleAnswer(ws: WebSocket, data: AnswerData): void {
  const userId = wsToUser.get(ws);
  if (!userId) {
    send(ws, 'error', { message: 'Not authenticated' });
    return;
  }

  const game = games.get(data.gameId);
  if (!game) {
    send(ws, 'error', { message: 'Game not found' });
    return;
  }

  if (game.status !== 'in_progress') {
    send(ws, 'error', { message: 'Game is not in progress' });
    return;
  }

  if (data.questionIndex !== game.currentQuestion) {
    send(ws, 'error', { message: 'Wrong question index' });
    return;
  }

  const player = game.players.find((p) => p.index === userId);
  if (!player) {
    send(ws, 'error', { message: 'Not a player in this game' });
    return;
  }

  if (player.hasAnswered) {
    send(ws, 'error', { message: 'Already answered' });
    return;
  }

  if (!Number.isInteger(data.answerIndex) || data.answerIndex < 0 || data.answerIndex > 3) {
    send(ws, 'error', { message: 'Invalid answer index' });
    return;
  }

  player.hasAnswered = true;
  game.playerAnswers.set(userId, {
    answerIndex: data.answerIndex,
    timestamp: Date.now(),
  });

  send(ws, 'answer_accepted', { questionIndex: data.questionIndex });

  checkAllAnswered(game);
}

function handleDisconnect(ws: WebSocket): void {
  const userId = wsToUser.get(ws);
  if (!userId) return;

  wsToUser.delete(ws);

  const user = findUserByIndex(userId);
  if (user) {
    user.ws = undefined;
  }

  const gameId = userToGame.get(userId);
  if (!gameId) return;

  const game = games.get(gameId);
  if (!game) return;

  if (game.hostId === userId) {
    userToGame.delete(userId);
    finishGameBecauseHostLeft(game);
    return;
  }

  const playerIdx = game.players.findIndex((p) => p.index === userId);
  if (playerIdx === -1) return;

  game.players.splice(playerIdx, 1);
  userToGame.delete(userId);

  broadcast(game, 'update_players', getPlayersData(game));

  if (game.status === 'in_progress' && game.players.length === 0) {
    if (game.questionTimer) clearTimeout(game.questionTimer);
    game.status = 'finished';
    return;
  }

  if (game.status === 'in_progress') {
    checkAllAnswered(game);
  }
}

wss.on('connection', (ws: WebSocket) => {
  ws.on('message', (raw: Buffer | string) => {
    try {
      const message: WSMessage = JSON.parse(raw.toString());
      const { type, data } = message;

      switch (type) {
        case 'reg':
          handleReg(ws, data as RegData);
          break;
        case 'create_game':
          handleCreateGame(ws, data as CreateGameData);
          break;
        case 'join_game':
          handleJoinGame(ws, data as JoinGameData);
          break;
        case 'start_game':
          handleStartGame(ws, data as StartGameData);
          break;
        case 'answer':
          handleAnswer(ws, data as AnswerData);
          break;
        default:
          send(ws, 'error', { message: `Unknown command: ${type}` });
      }
    } catch {
      send(ws, 'error', { message: 'Invalid JSON' });
    }
  });

  ws.on('close', () => handleDisconnect(ws));
});

wss.on('listening', () => {
  console.log(`WebSocket server is running on ws://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});

wss.on('error', (error) => {
  console.error('WebSocket server failed to start:', error);
});
