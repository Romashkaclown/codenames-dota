// Codenames: Dota — игровой сервер (Cloudflare Worker + Durable Object на каждую комнату).
// Сервер хранит игру, проверяет правила, ведёт таймер и чат и рассылает состояние всем игрокам по WebSocket.
import { DurableObject } from "cloudflare:workers";

const VER = 11;
const BONUS = 20;
const WORDS = `Пудж Инвокер Тинкер Сларк Мипо Антимаг Джагернаут Кристалка Лина Лион Зевс Акс Бристл Тайд Энигма Медуза Фантомка Шейкер Течис Рики Снайпер Дровка Виндранжер Луна Мирана Хускар Тролль Урса Свен Кунка Слардар Ликан Пивовар Рубик Морф Террорблейд Войд Спектра Лешрак Шторм Эмбер Земеля Ворлок Вайпер Веник Некр Висп Тимбер Огр Пангольер Марс Дазл Омник Чен Энча Бэтрайдер Клинкз Аркан Мидас Аганим Блинк БКБ Рапира Сатаник Бутылка Сапоги Транквилы Мекан Пайп Хекс Радианс Баттерфляй Дагон Танго Фласка Кларити Даст Смок Телепорт Манта Дезолятор Скади Абиссал Линка Вангард Блейдмейл Глиммер Форс Еул Кираса Сердце Мьёльнир Шива Октарин Аегис Сыр Мид Лес Крип Фарм Ганк Пуш Руна Рошан Трон Вышка Барак Ластхит Денай Стак Курьер Байбек Керри Саппорт Хардлайн Изилайн Тильт Репорт Рампага Ульта Фонтан Таверна Скан Глиф Аутпост Лотос Торментор Вард Мут Пинг Пик Бан Драфт Шоп Сайдшоп ММР Калибровка Лоупул Батлпас Аркана Фид Смурф Хук Стан Сайленс Инвиз Ваншот Камбек Мегакрипы Река Нейтралка Дейзик Ланс Ферзь Сплитпуш Хайграунд Тиммейт Мана Реген Крит Уворот Баш Вампиризм Кулдаун Агро Бэкдор Тайминг Инициация Хилка Сейв Мета Нерф Апдейт Турнир Инвайт Чемпион Вейв Пул Кэмп Рандом Кайт Джангл Ротация`.split(/\s+/);
const TIMERS = [0, 30, 45, 60, 90, 120, 180, 240];
const TN = { r: "Свет", d: "Тьма" };
const CN = { r: "Свет", d: "Тьма", n: "нейтральная", a: "Рошан!" };
const tt = (x) => x === "r" || x === "d";
const other = (t) => (t === "r" ? "d" : "r");
const validRoom = (s) => /^[a-z0-9]{3,12}$/.test(s);
const validId = (s) => typeof s === "string" && /^[a-z0-9]{6,16}$/.test(s);
const cleanText = (s, n) => (typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n) : "");

const hashStr = (s) => { let h = 1779033703 ^ s.length; for (let i = 0; i < s.length; i++) { h = Math.imul(h ^ s.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); } return h >>> 0; };
const rng = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const shuffle = (arr, r) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function deal(room, g) {
  const r = rng(hashStr(room + ":" + g));
  const words = shuffle([...new Set(WORDS)], r).slice(0, 25);
  const first = r() < 0.5 ? "r" : "d";
  const key = shuffle([...Array(9).fill(first), ...Array(8).fill(other(first)), ...Array(7).fill("n"), "a"], r);
  return { words, key, first };
}

const cors = { "access-control-allow-origin": "*" };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const room = (url.searchParams.get("room") || "").toLowerCase();
      if (!validRoom(room)) return new Response("bad room", { status: 400, headers: cors });
      if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426, headers: cors });
      return env.ROOM.getByName(room).fetch(req);
    }
    return new Response("codenames-dota server ok, v" + VER, { headers: { "content-type": "text/plain; charset=utf-8", ...cors } });
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.s = null;
    this.d = null;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => { this.s = (await ctx.storage.get("s")) || null; });
  }

  // ---------- состояние ----------
  init(room) {
    if (!this.s) this.s = { room, g: 0, open: Array(25).fill(false), turn: null, hist: [], tc: 120, tg: 60, dl: 0, logs: [], roles: {}, ph: "clue", clue: null };
    this.ensure();
  }
  ensure() {
    const s = this.s;
    if (!this.d || this.d.g !== s.g) this.d = { g: s.g, ...deal(s.room, s.g) };
    if (!tt(s.turn)) s.turn = this.d.first;
    if (s.ph !== "clue" && s.ph !== "guess") { s.ph = "guess"; s.clue = null; }
    if (!TIMERS.includes(s.tc)) s.tc = 120;
    if (!TIMERS.includes(s.tg)) s.tg = 60;
  }
  async save() { await this.ctx.storage.put("s", this.s); }
  left(t) { return this.d.key.filter((k, i) => k === t && !this.s.open[i]).length; }
  result() {
    const s = this.s, ai = this.d.key.indexOf("a");
    if (s.open[ai]) { const h = [...s.hist].reverse().find((h) => h.i === ai); return { w: other(h ? h.turn : s.turn), why: "открыли Рошана" }; }
    if (!this.left("r")) return { w: "r", why: "все слова найдены" };
    if (!this.left("d")) return { w: "d", why: "все слова найдены" };
    return null;
  }
  socks() { return this.ctx.getWebSockets().filter((w) => w.readyState === 1); }
  att(ws) { return ws.deserializeAttachment() || { id: "", nick: "", team: "", role: "op", picks: [] }; }
  setAtt(ws, a) { ws.serializeAttachment(a); }
  players() {
    const m = new Map();
    for (const w of this.socks()) { const a = this.att(w); if (a.id && a.nick && (!m.has(a.id) || a.team)) m.set(a.id, a); }
    return [...m.values()];
  }
  capOf(t) { return this.players().find((p) => p.team === t && p.role === "cap"); }
  anyTeam() { return this.players().some((x) => tt(x.team)); }
  needClue() { return this.s.ph === "clue" && !!this.capOf(this.s.turn); }
  forId(id, fn) { for (const w of this.socks()) { const a = this.att(w); if (a.id === id) { fn(a); this.setAtt(w, a); } } }
  clearPicks() { for (const w of this.socks()) { const a = this.att(w); if (a.picks && a.picks.length) { a.picks = []; this.setAtt(w, a); } } }
  log(k, text, a, c = "") {
    const s = this.s;
    s.logs.push({ id: Math.random().toString(36).slice(2, 12), k, text, c, nick: a ? a.nick : "", team: a ? a.team : "", role: a ? a.role : "op", t: Date.now() });
    if (s.logs.length > 60) s.logs = s.logs.slice(-60);
  }
  async resetTimer() {
    const s = this.s;
    const dur = this.needClue() ? s.tc : s.tg;
    if (dur && this.anyTeam() && !this.result()) { s.dl = Date.now() + dur * 1000; await this.ctx.storage.setAlarm(s.dl); }
    else { s.dl = 0; await this.ctx.storage.deleteAlarm(); }
  }

  async startTurn() {
    const s = this.s;
    s.ph = "clue"; s.clue = null;
    this.clearPicks();
    await this.resetTimer();
  }

  // ---------- рассылка ----------
  view(a) {
    const s = this.s, res = this.result();
    const isCap = tt(a.team) && a.role === "cap";
    return {
      t: "state", ver: VER, now: Date.now(), room: s.room, g: s.g, turn: s.turn, tc: s.tc, tg: s.tg, dl: s.dl, res,
      ph: this.needClue() ? "clue" : "guess", clue: s.clue,
      left: { r: this.left("r"), d: this.left("d"), n: this.left("n") },
      cards: this.d.words.map((w, i) => ({ w, o: s.open[i], k: s.open[i] || res || isCap ? this.d.key[i] : null })),
      players: this.players().map((p) => ({ id: p.id, nick: p.nick, team: p.team, role: p.role, picks: p.picks || [] })),
      logs: s.logs, canUndo: s.hist.length > 0,
      me: { id: a.id, nick: a.nick, team: a.team, role: a.role, picks: a.picks || [] },
    };
  }
  broadcast() { for (const w of this.socks()) { try { w.send(JSON.stringify(this.view(this.att(w)))); } catch (e) {} } }
  err(ws, text) { try { ws.send(JSON.stringify({ t: "err", text })); } catch (e) {} }

  // ---------- подключение ----------
  async fetch(req) {
    const room = (new URL(req.url).searchParams.get("room") || "").toLowerCase();
    this.init(room);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.setAtt(server, { id: "", nick: "", team: "", role: "op", picks: [] });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (!this.s) return;
    this.ensure();
    let m;
    try { m = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m.t !== "string") return;
    const s = this.s, a = this.att(ws);
    const res = this.result();
    const canAct = () => a.id && a.nick && a.team === s.turn && a.role === "op" && !this.result() && !this.needClue();
    let changed = false;
    if ((m.t === "pick" || m.t === "open") && s.ph === "clue" && !this.capOf(s.turn) && a.team === s.turn) s.ph = "guess";

    switch (m.t) {
      case "hello": {
        if (!validId(m.id)) return this.err(ws, "Ошибка входа, обнови страницу");
        a.id = m.id; a.nick = cleanText(m.nick, 20); a.picks = [];
        const r = s.roles[a.id] || { team: tt(m.team) ? m.team : "", role: m.role === "cap" ? "cap" : "op" };
        a.team = tt(r.team) ? r.team : ""; a.role = r.role === "cap" ? "cap" : "op";
        if (a.role === "cap" && a.team) { const c = this.capOf(a.team); if (c && c.id !== a.id) a.role = "op"; }
        this.setAtt(ws, a);
        if (a.team) s.roles[a.id] = { team: a.team, role: a.role };
        if (!s.dl && a.team && !res) await this.resetTimer();
        changed = true; break;
      }
      case "nick": {
        if (!a.id) return;
        const n = cleanText(m.nick, 20); if (!n) return;
        this.forId(a.id, (x) => { x.nick = n; });
        break;
      }
      case "join": {
        if (!a.id || !a.nick) return this.err(ws, "Сначала введи ник");
        const team = tt(m.team) ? m.team : "", role = m.role === "cap" ? "cap" : "op";
        if (role === "cap" && team) { const c = this.capOf(team); if (c && c.id !== a.id) return this.err(ws, "В этой команде уже есть капитан: " + c.nick); }
        this.forId(a.id, (x) => { x.team = team; x.role = role; x.picks = []; });
        if (team) s.roles[a.id] = { team, role }; else delete s.roles[a.id];
        if (!s.dl && !res) await this.resetTimer();
        changed = true; break;
      }
      case "pick": {
        const i = m.i;
        if (!canAct() || !Number.isInteger(i) || i < 0 || i > 24 || s.open[i]) return;
        this.forId(a.id, (x) => { x.picks = x.picks && x.picks[0] === i ? [] : [i]; });
        break;
      }
      case "open": {
        const i = m.i;
        if (!canAct()) return this.err(ws, this.needClue() && a.team === s.turn ? "Подожди подсказку капитана" : "Сейчас не твой ход");
        if (!Number.isInteger(i) || i < 0 || i > 24 || s.open[i]) return;
        s.open[i] = true; s.hist.push({ i, turn: s.turn });
        const k = this.d.key[i];
        this.log("o", this.d.words[i], a, k);
        this.clearPicks();
        const r2 = this.result();
        if (r2) { this.log("s", (r2.w === "r" ? "Победа Сил Света" : "Победа Сил Тьмы") + " — " + r2.why); s.dl = 0; await this.ctx.storage.deleteAlarm(); }
        else if (k === s.turn) {
          if (s.dl) { s.dl += BONUS * 1000; await this.ctx.storage.setAlarm(s.dl); }
          this.log("s", "Угадали! " + TN[s.turn] + " отгадывает дальше" + (s.dl ? ", +" + BONUS + " с" : ""));
        } else { s.turn = other(s.turn); await this.startTurn(); }
        changed = true; break;
      }
      case "pass": {
        if (!canAct()) return;
        s.hist.push({ i: -1, turn: s.turn }); s.turn = other(s.turn);
        await this.startTurn();
        this.log("s", a.nick + " заканчивает ход. Ходит " + TN[s.turn]);
        changed = true; break;
      }
      case "undo": {
        if (!a.team) return;
        const h = s.hist.pop(); if (!h) return;
        if (h.i >= 0) s.open[h.i] = false;
        s.turn = h.turn; await this.startTurn();
        this.log("s", a.nick + " отменяет последнее действие");
        changed = true; break;
      }
      case "newgame": {
        if (!a.team) return;
        s.g++; s.open = Array(25).fill(false); s.hist = []; s.turn = null; this.ensure();
        await this.startTurn();
        this.log("s", a.nick + " начинает новую игру");
        changed = true; break;
      }
      case "timer": {
        if (!a.team) return this.err(ws, "Чтобы менять таймер, выбери команду");
        if (!TIMERS.includes(m.tc) || !TIMERS.includes(m.tg)) return;
        s.tc = m.tc; s.tg = m.tg; await this.resetTimer();
        const f = (x) => (x ? x + " с" : "без лимита");
        this.log("s", a.nick + " меняет таймер: капитан " + f(s.tc) + ", отгадывание " + f(s.tg));
        changed = true; break;
      }
      case "chat": {
        if (!a.id || !a.nick) return this.err(ws, "Сначала введи ник");
        if (a.role !== "cap" || !tt(a.team)) return this.err(ws, "Писать в чат могут только капитаны");
        if (res) return this.err(ws, "Игра окончена");
        if (a.team !== s.turn) return this.err(ws, "Подсказку можно написать только в свой ход");
        if (s.ph !== "clue") return this.err(ws, "Подсказка на этот ход уже есть");
        const text = cleanText(m.text, 60); if (!text) return;
        s.clue = text; s.ph = "guess"; this.clearPicks(); await this.resetTimer();
        this.log("q", text, a);
        changed = true; break;
      }
      default: return;
    }
    if (changed) await this.save();
    this.broadcast();
  }

  async alarm() {
    if (!this.s) return;
    this.ensure();
    const s = this.s;
    if (!s.dl || this.result()) return;
    if (Date.now() < s.dl - 200) { await this.ctx.storage.setAlarm(s.dl); return; }
    const was = s.turn;
    const phWas = this.needClue();
    s.hist.push({ i: -1, turn: s.turn }); s.turn = other(s.turn);
    await this.startTurn();
    this.log("s", "Время вышло: " + (phWas ? "капитан " + TN[was] + " не дал подсказку" : TN[was] + " не успели") + ". Ходит " + TN[s.turn]);
    await this.save();
    this.broadcast();
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye"); } catch (e) {}
    if (this.s) { this.ensure(); this.broadcast(); }
  }
  async webSocketError(ws) { if (this.s) { this.ensure(); this.broadcast(); } }
}
