const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key';

// Middleware
app.use(cors());
app.use(express.json());

// In-memory storage (use Redis in production)
const sessions = new Map();
const agents = new Map();
const waitingUsers = new Map();

// Session states
const SESSION_STATES = {
  WAITING: 'waiting',
  ACTIVE: 'active',
  ENDED: 'ended'
};

// Routes
app.get('/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

app.post('/session/create', (req, res) => {
  const { name, scheduledTime } = req.body;
  
  if (!name) {
    return res.status(400).json({ error: 'Name is required' });
  }

  const sessionId = uuidv4();
  const token = jwt.sign({ sessionId, name }, JWT_SECRET, { expiresIn: '1h' });
  
  const session = {
    id: sessionId,
    name,
    scheduledTime: scheduledTime || new Date().toISOString(),
    state: SESSION_STATES.WAITING,
    createdAt: new Date().toISOString(),
    participants: []
  };

  sessions.set(sessionId, session);
  
  // If scheduled for now, add to waiting queue
  const now = new Date();
  const scheduled = new Date(session.scheduledTime);
  
  if (scheduled <= now || (scheduled - now) < 60000) { // Within 1 minute
    waitingUsers.set(sessionId, {
      sessionId,
      name,
      joinedAt: new Date().toISOString()
    });
  }

  res.json({
    sessionId,
    token,
    state: session.state,
    waitingPosition: waitingUsers.size
  });
});

app.get('/session/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);
  
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }

  res.json({
    ...session,
    waitingPosition: waitingUsers.has(sessionId) ? Array.from(waitingUsers.keys()).indexOf(sessionId) + 1 : 0
  });
});

// Socket.IO connection handling
io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  // Authenticate socket connection
  socket.on('authenticate', (data) => {
    try {
      const { token, role } = data; // role: 'user' or 'agent'
      const decoded = jwt.verify(token, JWT_SECRET);
      
      socket.sessionId = decoded.sessionId;
      socket.role = role || 'user';
      socket.name = decoded.name;
      
      socket.join(decoded.sessionId);
      
      if (role === 'agent') {
        agents.set(socket.id, {
          socketId: socket.id,
          name: decoded.name,
          available: true,
          connectedAt: new Date().toISOString()
        });
        
        // Check for waiting users
        checkWaitingQueue();
      }
      
      socket.emit('authenticated', { 
        sessionId: decoded.sessionId, 
        role: socket.role,
        name: socket.name 
      });
      
    } catch (error) {
      socket.emit('auth_error', { message: 'Invalid token' });
    }
  });

  // WebRTC signaling
  socket.on('offer', (data) => {
    socket.to(socket.sessionId).emit('offer', {
      ...data,
      from: socket.id
    });
  });

  socket.on('answer', (data) => {
    socket.to(socket.sessionId).emit('answer', {
      ...data,
      from: socket.id
    });
  });

  socket.on('ice-candidate', (data) => {
    socket.to(socket.sessionId).emit('ice-candidate', {
      ...data,
      from: socket.id
    });
  });

  // Agent availability
  socket.on('agent_available', () => {
    if (socket.role === 'agent') {
      const agent = agents.get(socket.id);
      if (agent) {
        agent.available = true;
        checkWaitingQueue();
      }
    }
  });

  socket.on('agent_busy', () => {
    if (socket.role === 'agent') {
      const agent = agents.get(socket.id);
      if (agent) {
        agent.available = false;
      }
    }
  });

  // Call management
  socket.on('start_call', (data) => {
    const session = sessions.get(socket.sessionId);
    if (session) {
      session.state = SESSION_STATES.ACTIVE;
      session.startedAt = new Date().toISOString();
      
      // Remove from waiting queue
      waitingUsers.delete(socket.sessionId);
      
      io.to(socket.sessionId).emit('call_started', {
        sessionId: socket.sessionId,
        participants: session.participants
      });
    }
  });

  socket.on('end_call', () => {
    const session = sessions.get(socket.sessionId);
    if (session) {
      session.state = SESSION_STATES.ENDED;
      session.endedAt = new Date().toISOString();
      
      io.to(socket.sessionId).emit('call_ended', {
        sessionId: socket.sessionId,
        duration: session.startedAt ? 
          new Date() - new Date(session.startedAt) : 0
      });
    }
  });

  // Chat messages
  socket.on('chat_message', (data) => {
    io.to(socket.sessionId).emit('chat_message', {
      ...data,
      from: socket.name,
      timestamp: new Date().toISOString()
    });
  });

  // File sharing
  socket.on('file_shared', (data) => {
    io.to(socket.sessionId).emit('file_shared', {
      ...data,
      from: socket.name,
      timestamp: new Date().toISOString()
    });
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
    
    if (socket.role === 'agent') {
      agents.delete(socket.id);
    }
    
    // Notify other participants
    socket.to(socket.sessionId).emit('participant_left', {
      socketId: socket.id,
      name: socket.name
    });
  });
});

// Helper function to check waiting queue and assign agents
function checkWaitingQueue() {
  const availableAgents = Array.from(agents.values()).filter(agent => agent.available);
  
  if (availableAgents.length === 0) return;
  
  const waitingSessionIds = Array.from(waitingUsers.keys());
  
  for (let i = 0; i < Math.min(availableAgents.length, waitingSessionIds.length); i++) {
    const sessionId = waitingSessionIds[i];
    const agent = availableAgents[i];
    
    // Mark agent as busy
    agent.available = false;
    
    // Notify user that agent is joining
    io.to(sessionId).emit('agent_joining', {
      agentName: agent.name,
      message: 'An agent is joining your call...'
    });
    
    // Notify agent about the assignment
    io.to(agent.socketId).emit('call_assignment', {
      sessionId,
      userInfo: waitingUsers.get(sessionId)
    });
  }
}

// Cleanup expired sessions (run every 5 minutes)
setInterval(() => {
  const now = new Date();
  const expiredSessions = [];
  
  sessions.forEach((session, sessionId) => {
    const sessionAge = now - new Date(session.createdAt);
    const oneHour = 60 * 60 * 1000;
    
    if (sessionAge > oneHour && session.state !== SESSION_STATES.ACTIVE) {
      expiredSessions.push(sessionId);
    }
  });
  
  expiredSessions.forEach(sessionId => {
    sessions.delete(sessionId);
    waitingUsers.delete(sessionId);
  });
  
  if (expiredSessions.length > 0) {
    console.log(`Cleaned up ${expiredSessions.length} expired sessions`);
  }
}, 5 * 60 * 1000);

server.listen(PORT, () => {
  console.log(`Signaling server running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
});

module.exports = { app, server, io };
