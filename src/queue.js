import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { config } from './config.js';

export const QUEUE_NAME = process.env.QUEUE_NAME || 'agent-jobs';
export const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
export const queue = new Queue(QUEUE_NAME, { connection });
