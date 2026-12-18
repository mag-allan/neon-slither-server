const { WebSocketServer } = require('ws');
const http = require('http');

const PORT = process.env.PORT || 8080;
const TICK_RATE = 20;
const TICK_MS = 1000 / TICK_RATE;

const INITIAL_LENGTH = 14;
const SEGMENT_SPACING = 6;
const BASE_SPEED = 215;
const BOOST_SPEED = 375;
const TURN_SPEED = 4.6;
const VIEWPORT_CULL_RADIUS = 1900;

const BOT_NAMES = [
    "ViperX", "NeonByte", "ShadowCoil", "ZeroCool", "HyperFang",
    "PulseRider", "Glitch", "NovaStrike", "CyberBoa", "ApexPredator",
    "BitCrusher", "IonStorm", "KobraKai", "Zenith", "PhantomTail",
    "Starlight", "TurboSnek", "DataWorm", "OmegaNode", "Quantum"
];

const SKIN_IDS = ['cyan', 'plasma', 'venom', 'solar', 'rgb', 'void', 'coral', 'gold'];

const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ status: 'ok', activeRooms: rooms.size }));
});

const wss = new WebSocketServer({ server });
const rooms = new Map();

function getWorldSize(arenaSize) {
    if (arenaSize === 'massive') return 8000;
    if (arenaSize === 'compact') return 2200;
    return 3600;
}

function getSnakeRadius(length) {
    return Math.min(28, 11 + Math.pow(length, 0.36) * 1.45);
}

function normalizeAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
}

function steerTowards(currentAngle, targetAngle, maxTurn) {
    const diff = normalizeAngle(targetAngle - currentAngle);
    if (Math.abs(diff) <= maxTurn) return targetAngle;
    return normalizeAngle(currentAngle + Math.sign(diff) * maxTurn);
}

function generateSegments(x, y, angle, length) {
    const segs = [];
    for (let i = 0; i < length; i++) {
        segs.push({
            x: x - Math.cos(angle) * i * SEGMENT_SPACING,
            y: y - Math.sin(angle) * i * SEGMENT_SPACING
        });
    }
    return segs;
}

function getOrCreateRoom(roomId) {
    const cleanId = String(roomId || 'PUBLIC-1').toUpperCase().slice(0, 16);
    if (!rooms.has(cleanId)) {
        const isPublic = cleanId.startsWith('PUBLIC-');
        const arenaSize = isPublic ? 'massive' : 'standard';
        const room = {
            id: cleanId,
            arenaSize,
            botFill: true,
            players: new Map(),
            bots: [],
            orbs: [],
            nextOrbId: 1
        };
        populateRoomEntities(room);
        rooms.set(cleanId, room);
    }
    return rooms.get(cleanId);
}

function spawnOrb(room, x, y, value = 1, color = null, isDrop = false) {
    const worldSize = getWorldSize(room.arenaSize);
    const palette = ['#22d3ee', '#f472b6', '#4ade80', '#fbbf24', '#a855f7', '#fb7185', '#38bdf8'];
    room.orbs.push({
        id: room.nextOrbId++,
        x: x !== undefined ? Math.round(x) : Math.round((Math.random() - 0.5) * (worldSize - 140)),
        y: y !== undefined ? Math.round(y) : Math.round((Math.random() - 0.5) * (worldSize - 140)),
        value: Number(value.toFixed(2)),
        radius: isDrop ? Math.min(13, Math.round(6 + value * 1.3)) : Math.round(5 + Math.random() * 2),
        color: color || palette[Math.floor(Math.random() * palette.length)],
        isDrop
    });
}

function createBot(room, idx) {
    const worldSize = getWorldSize(room.arenaSize);
    const margin = 350;
    const x = (Math.random() - 0.5) * (worldSize - margin * 2);
    const y = (Math.random() - 0.5) * (worldSize - margin * 2);
    const angle = Math.random() * Math.PI * 2;
    const length = INITIAL_LENGTH + Math.floor(Math.random() * 28);
    return {
        id: `bot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        isBot: true,
        name: BOT_NAMES[(idx + Math.floor(Math.random() * BOT_NAMES.length)) % BOT_NAMES.length],
        skinId: SKIN_IDS[Math.floor(Math.random() * SKIN_IDS.length)],
        x, y,
        angle,
        targetAngle: angle,
        length,
        boosting: false,
        aiTimer: 0,
        alive: true,
        segments: generateSegments(x, y, angle, length)
    };
}

function populateRoomEntities(room) {
    const targetOrbs = room.arenaSize === 'massive' ? 950 : (room.arenaSize === 'compact' ? 160 : 340);
    while (room.orbs.length < targetOrbs) {
        spawnOrb(room);
    }
    const targetBots = room.botFill ? (room.arenaSize === 'massive' ? 28 : 12) : 0;
    while (room.bots.length < targetBots) {
        room.bots.push(createBot(room, room.bots.length));
    }
}

function eliminateSnake(room, snake, killer = null) {
    const orbStep = Math.max(1, Math.floor(snake.segments.length / Math.min(40, snake.segments.length)));
    const orbValue = Math.max(1.5, (snake.length * 0.65) / (snake.segments.length / orbStep));

    for (let i = 0; i < snake.segments.length; i += orbStep) {
        const seg = snake.segments[i];
        spawnOrb(
            room,
            seg.x + (Math.random() - 0.5) * 18,
            seg.y + (Math.random() - 0.5) * 18,
            orbValue,
            '#22d3ee',
            true
        );
    }

    if (killer && !killer.isBot && killer.ws) {
        killer.kills = (killer.kills || 0) + 1;
        sendJson(killer.ws, { type: 'kill', victim: snake.name });
    }

    if (!snake.isBot) {
        snake.alive = false;
        if (snake.ws) {
            sendJson(snake.ws, {
                type: 'eliminated',
                finalLength: Math.floor(snake.length),
                kills: snake.kills || 0
            });
        }
    }
}

function updateSnakePhysics(room, snake, dt) {
    const canBoost = snake.length > INITIAL_LENGTH + 2;
    const isBoosting = snake.boosting && canBoost;
    const speed = isBoosting ? BOOST_SPEED : BASE_SPEED;

    snake.x += Math.cos(snake.angle) * speed * dt;
    snake.y += Math.sin(snake.angle) * speed * dt;

    if (isBoosting) {
        const cost = 3.2 * dt;
        snake.length = Math.max(INITIAL_LENGTH, snake.length - cost);
        snake.boostDropAcc = (snake.boostDropAcc || 0) + cost;
        if (snake.boostDropAcc >= 1.2) {
            snake.boostDropAcc = 0;
            const tail = snake.segments[snake.segments.length - 1];
            if (tail) spawnOrb(room, tail.x, tail.y, 0.85, '#38bdf8', true);
        }
    }

    if (snake.segments.length === 0) {
        snake.segments.push({ x: snake.x, y: snake.y });
    } else {
        snake.segments[0].x = snake.x;
        snake.segments[0].y = snake.y;
    }

    const desiredSegs = Math.floor(snake.length);
    while (snake.segments.length < desiredSegs) {
        const last = snake.segments[snake.segments.length - 1];
        snake.segments.push({ x: last.x, y: last.y });
    }
    while (snake.segments.length > desiredSegs && snake.segments.length > 2) {
        snake.segments.pop();
    }

    for (let i = 1; i < snake.segments.length; i++) {
        const prev = snake.segments[i - 1];
        const curr = snake.segments[i];
        const dx = prev.x - curr.x;
        const dy = prev.y - curr.y;
        const dist = Math.hypot(dx, dy);
        if (dist > SEGMENT_SPACING) {
            const ratio = (dist - SEGMENT_SPACING) / dist;
            curr.x += dx * ratio;
            curr.y += dy * ratio;
        }
    }

    const headRadius = getSnakeRadius(snake.length);
    const eatDistSq = (headRadius + 16) * (headRadius + 16);
    for (let i = room.orbs.length - 1; i >= 0; i--) {
        const orb = room.orbs[i];
        const dx = snake.x - orb.x;
        const dy = snake.y - orb.y;
        if (dx * dx + dy * dy < eatDistSq) {
            snake.length += orb.value * 0.4;
            room.orbs.splice(i, 1);
        }
    }
}

function sendJson(ws, payload) {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(payload));
    }
}

wss.on('connection', (ws) => {
    const clientId = `p_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    let activeRoom = null;

    ws.on('message', (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw);
        } catch (e) {
            return;
        }

        if (msg.type === 'join_room') {
            if (activeRoom) {
                activeRoom.players.delete(clientId);
            }
            activeRoom = getOrCreateRoom(msg.roomId);
            activeRoom.players.set(clientId, {
                id: clientId,
                ws,
                name: String(msg.name || 'Player').slice(0, 15),
                skinId: msg.skinId || 'cyan',
                x: 0,
                y: 0,
                angle: 0,
                targetAngle: 0,
                length: INITIAL_LENGTH,
                boosting: false,
                alive: false,
                kills: 0,
                segments: []
            });

            sendJson(ws, {
                type: 'room_joined',
                clientId,
                roomId: activeRoom.id,
                settings: { arenaSize: activeRoom.arenaSize, botFill: activeRoom.botFill }
            });
        }

        if (!activeRoom) return;
        const player = activeRoom.players.get(clientId);
        if (!player) return;

        if (msg.type === 'update_profile') {
            if (msg.name) player.name = String(msg.name).slice(0, 15);
            if (msg.skinId) player.skinId = msg.skinId;
        }

        if (msg.type === 'update_settings') {
            if (msg.arenaSize) activeRoom.arenaSize = msg.arenaSize;
            if (typeof msg.botFill === 'boolean') activeRoom.botFill = msg.botFill;
            populateRoomEntities(activeRoom);
        }

        if (msg.type === 'spawn') {
            const worldSize = getWorldSize(activeRoom.arenaSize);
            player.name = String(msg.name || player.name).slice(0, 15);
            player.skinId = msg.skinId || player.skinId;
            player.x = (Math.random() - 0.5) * (worldSize * 0.65);
            player.y = (Math.random() - 0.5) * (worldSize * 0.65);
            player.angle = Math.random() * Math.PI * 2;
            player.targetAngle = player.angle;
            player.length = INITIAL_LENGTH;
            player.boosting = false;
            player.alive = true;
            player.kills = 0;
            player.segments = generateSegments(player.x, player.y, player.angle, INITIAL_LENGTH);
        }

        if (msg.type === 'input' && player.alive) {
            if (typeof msg.targetAngle === 'number' && isFinite(msg.targetAngle)) {
                player.targetAngle = msg.targetAngle;
            }
            player.boosting = !!msg.boosting;
        }

        if (msg.type === 'leave_arena') {
            player.alive = false;
        }
    });

    ws.on('close', () => {
        if (activeRoom) {
            activeRoom.players.delete(clientId);
            if (activeRoom.players.size === 0 && !activeRoom.id.startsWith('PUBLIC-')) {
                rooms.delete(activeRoom.id);
            }
        }
    });
});

setInterval(() => {
    const dt = TICK_MS / 1000;

    for (const room of rooms.values()) {
        if (room.players.size === 0) continue;

        const worldSize = getWorldSize(room.arenaSize);
        const halfWorld = worldSize / 2;

        const targetOrbs = room.arenaSize === 'massive' ? 950 : (room.arenaSize === 'compact' ? 160 : 340);
        while (room.orbs.length < targetOrbs) spawnOrb(room);

        const targetBots = room.botFill ? Math.max(0, (room.arenaSize === 'massive' ? 30 : 12) - room.players.size) : 0;
        while (room.bots.length < targetBots) room.bots.push(createBot(room, room.bots.length));
        while (room.bots.length > targetBots) room.bots.pop();

        for (const p of room.players.values()) {
            if (!p.alive) continue;
            p.angle = steerTowards(p.angle, p.targetAngle, TURN_SPEED * 1.15 * dt);
            updateSnakePhysics(room, p, dt);

            if (Math.abs(p.x) >= halfWorld || Math.abs(p.y) >= halfWorld) {
                eliminateSnake(room, p, null);
            }
        }

        for (let i = room.bots.length - 1; i >= 0; i--) {
            const bot = room.bots[i];
            bot.aiTimer -= dt;
            if (bot.aiTimer <= 0) {
                bot.aiTimer = 0.2;
                if (Math.abs(bot.x) > halfWorld - 280 || Math.abs(bot.y) > halfWorld - 280) {
                    bot.targetAngle = Math.atan2(-bot.y, -bot.x);
                } else if (Math.random() < 0.35) {
                    bot.targetAngle = normalizeAngle(bot.angle + (Math.random() - 0.5) * 1.4);
                }
            }
            bot.angle = steerTowards(bot.angle, bot.targetAngle, TURN_SPEED * dt);
            updateSnakePhysics(room, bot, dt);

            if (Math.abs(bot.x) >= halfWorld || Math.abs(bot.y) >= halfWorld) {
                eliminateSnake(room, bot, null);
                room.bots.splice(i, 1);
            }
        }

        const activeSnakes = [];
        for (const p of room.players.values()) if (p.alive) activeSnakes.push(p);
        for (const b of room.bots) if (b.alive) activeSnakes.push(b);

        for (const snake of activeSnakes) {
            if (!snake.alive) continue;
            const headR = getSnakeRadius(snake.length) * 0.82;

            for (const other of activeSnakes) {
                if (other.id === snake.id || !other.alive) continue;
                if (Math.abs(snake.x - other.x) > 1200 || Math.abs(snake.y - other.y) > 1200) continue;

                const bodyR = getSnakeRadius(other.length) * 0.88;
                const hitDistSq = (headR + bodyR) * (headR + bodyR);

                for (let s = 2; s < other.segments.length; s++) {
                    const seg = other.segments[s];
                    const dx = snake.x - seg.x;
                    const dy = snake.y - seg.y;
                    if (dx * dx + dy * dy < hitDistSq) {
                        eliminateSnake(room, snake, other);
                        if (snake.isBot) {
                            const idx = room.bots.indexOf(snake);
                            if (idx !== -1) room.bots.splice(idx, 1);
                        }
                        break;
                    }
                }
                if (!snake.alive) break;
            }
        }

        const leaderboard = activeSnakes
            .map(s => ({ id: s.id, name: s.name, length: Math.floor(s.length), x: Math.round(s.x), y: Math.round(s.y), skinId: s.skinId }))
            .sort((a, b) => b.length - a.length);

        const roster = Array.from(room.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            skinId: p.skinId,
            alive: p.alive
        }));

        for (const client of room.players.values()) {
            const camX = client.alive ? client.x : 0;
            const camY = client.alive ? client.y : 0;

            const visibleSnakes = [];
            for (const s of activeSnakes) {
                if (Math.abs(s.x - camX) <= VIEWPORT_CULL_RADIUS && Math.abs(s.y - camY) <= VIEWPORT_CULL_RADIUS) {
                    const step = Math.max(1, Math.floor(s.segments.length / 40));
                    const trail = [];
                    for (let i = 0; i < s.segments.length; i += step) {
                        trail.push([Math.round(s.segments[i].x), Math.round(s.segments[i].y)]);
                    }
                    visibleSnakes.push({
                        id: s.id,
                        name: s.name,
                        skinId: s.skinId,
                        x: Math.round(s.x),
                        y: Math.round(s.y),
                        angle: Number(s.angle.toFixed(3)),
                        length: Math.floor(s.length),
                        boosting: s.boosting,
                        trail
                    });
                }
            }

            const visibleOrbs = [];
            for (const o of room.orbs) {
                if (Math.abs(o.x - camX) <= VIEWPORT_CULL_RADIUS && Math.abs(o.y - camY) <= VIEWPORT_CULL_RADIUS) {
                    visibleOrbs.push([o.id, o.x, o.y, o.radius, o.color, o.isDrop ? 1 : 0]);
                }
            }

            sendJson(client.ws, {
                type: 'state',
                settings: { arenaSize: room.arenaSize, botFill: room.botFill },
                snakes: visibleSnakes,
                orbs: visibleOrbs,
                leaderboard: leaderboard.slice(0, 10),
                minimapDots: leaderboard.map(s => [s.id, s.x, s.y, s.skinId]),
                totalLive: activeSnakes.length,
                roster
            });
        }
    }
}, TICK_MS);

server.listen(PORT, () => {
    console.log(`Neon Slither 100+ Player Server running on port ${PORT}`);
});
