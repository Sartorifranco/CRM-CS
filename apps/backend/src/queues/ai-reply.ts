import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const AI_REPLY_QUEUE = 'ai-reply';

export interface AiReplyJobData {
  conversationId: string;
  messageId?: string;
  deferrals?: number;
}

let queue: Queue<AiReplyJobData> | undefined;

export function getAiReplyQueue(): Queue<AiReplyJobData> {
  if (!queue) {
    queue = new Queue<AiReplyJobData>(AI_REPLY_QUEUE, {
      connection: {
        url: redisUrl(),
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
        retryStrategy: (times: number) => (times > 2 ? null : Math.min(times * 200, 1000)),
      },
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 50,
        attempts: 3,
        backoff: { type: 'exponential', delay: 3000 },
      },
    });
    queue.on('error', (error: Error) => {
      console.error('Cola ai-reply:', error.message);
    });
  }
  return queue;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('queue_timeout'));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function enqueueAiReply(data: AiReplyJobData): Promise<void> {
  if (!data.conversationId) {
    throw new Error('Job de ai-reply incompleto');
  }
  const replyQueue = getAiReplyQueue();
  try {
    await withTimeout(
      replyQueue.add(
        'reply',
        {
          conversationId: data.conversationId,
          messageId: data.messageId,
        },
        data.messageId ? { jobId: `ai-reply-${data.messageId}` } : undefined,
      ),
      4000,
    );
  } catch (error) {
    if (error instanceof Error && error.message.toLowerCase().includes('already exists')) {
      return;
    }
    throw error;
  }
}
