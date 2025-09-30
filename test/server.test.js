const request = require('supertest');
const { app, server } = require('../server');

describe('Signaling Server', () => {
  afterAll((done) => {
    server.close(done);
  });

  describe('GET /health', () => {
    it('should return health status', async () => {
      const response = await request(app)
        .get('/health')
        .expect(200);
      
      expect(response.body).toHaveProperty('status', 'OK');
      expect(response.body).toHaveProperty('timestamp');
    });
  });

  describe('POST /session/create', () => {
    it('should create a new session', async () => {
      const response = await request(app)
        .post('/session/create')
        .send({ name: 'Test User' })
        .expect(200);
      
      expect(response.body).toHaveProperty('sessionId');
      expect(response.body).toHaveProperty('token');
      expect(response.body).toHaveProperty('state', 'waiting');
    });

    it('should return error for missing name', async () => {
      const response = await request(app)
        .post('/session/create')
        .send({})
        .expect(400);
      
      expect(response.body).toHaveProperty('error', 'Name is required');
    });
  });
});
