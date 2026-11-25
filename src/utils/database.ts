import { PoolClient } from 'pg';
import { FastifyInstance } from 'fastify';
import { SQLQuery } from '../sql/index.js';
import { dbsyncRequestCount, requestErrorLabels } from './prometheus.js';

const instrumentedClients = new WeakSet<PoolClient>();
const success = { error_code: 'none', status_code: 'none' };

const instrumentQueries = (client: PoolClient) => {
  if (instrumentedClients.has(client)) return;
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;

  client.query = ((...args: unknown[]) => {
    const callback = args[args.length - 1];

    if (typeof callback === 'function') {
      args[args.length - 1] = function (this: unknown, error: unknown, ...values: unknown[]) {
        dbsyncRequestCount.inc(error ? requestErrorLabels(error) : success);
        return Reflect.apply(callback, this, [error, ...values]);
      };
    }

    try {
      const result = query(...args);
      // pg also accepts streams and callbacks. Keep their original return values.

      if (result instanceof Promise) {
        return result.then(
          value => {
            dbsyncRequestCount.inc(success);
            return value;
          },
          error => {
            dbsyncRequestCount.inc(requestErrorLabels(error));
            throw error;
          },
        );
      }
      return result;
    } catch (error) {
      dbsyncRequestCount.inc(requestErrorLabels(error));
      throw error;
    }
  }) as PoolClient['query'];
  instrumentedClients.add(client);
};

export const getDbSync = async (fastify: FastifyInstance): Promise<PoolClient> => {
  try {
    const clientDbSync = await fastify.pg.dbSync.connect();

    instrumentQueries(clientDbSync);
    dbsyncRequestCount.inc(success);
    return clientDbSync;
  } catch (error) {
    dbsyncRequestCount.inc(requestErrorLabels(error));
    console.error(`Error while connecting to DB Sync.`, error);
    throw error;
  }
};

export const gracefulRelease = (clientDbSync: PoolClient) => {
  if (!clientDbSync) return;
  try {
    clientDbSync.release();
  } catch (error) {
    console.warn(error);
  }
};

// Bounded pre-check for the totals endpoints. Runs one of the *_total_over_limit
// queries (which append the limit as their last parameter) and returns whether
// the address/account has more tx outputs than the configured limit.
export const isOverTxOutLimit = async (
  clientDbSync: PoolClient,
  query: 'accounts_stake_address_addresses_total_over_limit' | 'addresses_address_total_over_limit',
  parameters: unknown[],
  limit: number,
): Promise<boolean> => {
  const { rows } = await clientDbSync.query<{ over_limit: boolean }>(SQLQuery.get(query), [
    ...parameters,
    limit,
  ]);

  return rows[0].over_limit;
};
