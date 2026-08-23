import express from 'express';
import { testConnection } from '../lib/mysql.js';

const router = express.Router();

router.post('/test-connection', async (req, res) => {
  const { host, user, database } = req.body;
  if (!host || !user || !database) return res.status(400).json({ ok: false, error: 'host, user, and database are required' });
  res.json(await testConnection(req.body));
});

export default router;
