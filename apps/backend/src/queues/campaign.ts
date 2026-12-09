import { Queue } from 'bullmq';
import { redisUrl } from '../lib/redis';

export const CAMPAIGN_SEND_QUEUE = 'campaign-send';

export interface CampaignSendJobData {
  tenantId: string;
  campaignId: string;
}

let queue: Queue<CampaignSendJobData> | undefined;

export function getCampaignQueue(): Queue<CampaignSendJobData> {
  if (!queue) {
    queue = new Queue<CampaignSendJobData>(CAMPAIGN_SEND_QUEUE, {
      connection: {
        url: redisUrl(),
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
        retryStrategy: (times: number) => (times > 2 ? null : Math.min(times * 200, 1000)),
      },
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 20,
        attempts: 3,
        backoff: { type: 'fixed', delay: 5000 },
      },
    });
    queue.on('error', (error: Error) => {
      console.error('Cola campaign-send:', error.message);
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

export async function enqueueCampaignSend(data: CampaignSendJobData): Promise<void> {
  if (!data.tenantId || !data.campaignId) {
    throw new Error('Job de campaña incompleto');
  }
  const campaignQueue = getCampaignQueue();
  try {
    await withTimeout(
      campaignQueue.add('send', data, {
        jobId: `campaign-send-${data.campaignId}`,
      }),
      4000,
    );
  } catch (error) {
    if (error instanceof Error && error.message.toLowerCase().includes('already exists')) {
      return;
    }
    throw error;
  }
}
