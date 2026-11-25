import fastifyCors from '@fastify/cors';
import fastifyPostgres from '@fastify/postgres';
import * as Sentry from '@sentry/node';
import fastify, { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import os from 'os';
import { getConfig } from './config.js';
import { registerRoute } from './utils/common.js';
import { errorHandler, notFoundHandler } from './utils/error-handler.js';
import { createRequire } from 'module';
import { registerMithrilProxy } from './proxies/mithril.js';
import fastifyMetrics from 'fastify-metrics';
import { initMetrics } from './utils/metrics.js';
import { initPrometheusMetrics } from './utils/prometheus.js';

const esmRequire = createRequire(import.meta.url);
const packageJson = esmRequire('../package.json');

const config = getConfig();

const start = (options = {}): FastifyInstance => {
  const app = fastify(options);

  if (process.env.SENTRY_DSN) {
    console.info('Sentry is ON');

    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: 'production',
      release: `blockfrost-backend@${packageJson.version}`,
      serverName: os.hostname(),
      sampleRate: 0.01,
      // Sentry 11 collects request data by default, keep the v10 baseline.
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: {
          request: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
          response: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
        },
        httpBodies: [],
        urlQueryParams: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
        databaseQueryData: false,
        queues: false,
      },
      integrations: [
        // Sentry 11 captures Fastify handler errors automatically, ryo never reported them.
        Sentry.fastifyIntegration({ shouldHandleError: () => false }),
      ],
    });
  }

  // handle cbor media type
  app.addContentTypeParser(['application/cbor'], (_request: FastifyRequest, payload, done) => {
    done(null, payload);
  });

  // ORDERING BASED ON https://www.fastify.io/docs/latest/Guides/Getting-Started/#loading-order-of-your-plugins
  // Note: We don't use custom decorators and hooks (parts 3-4 from ^)

  app.register(fastifyCors, {
    origin: '*',
  });

  if (config.server.prometheusMetrics) {
    app.register(fastifyMetrics, {
      endpoint: '/prometheus',
      routeMetrics: {
        enabled: {
          histogram: true,
          summary: config.server.prometheusMetricsSummaries,
        },
      },
      defaultMetrics: {
        enabled: true,
      },
    });
  }

  app.after(() => {
    // Expose the registry to pm2-prom-module after the metrics plugin loads.
    // The exporter on port 9988 collects metrics from all PM2 workers.
    if (config.server.prometheusMetrics) {
      initPrometheusMetrics(app);
      const stopMetrics = initMetrics(app.metrics.client.register);

      app.addHook('onClose', async () => stopMetrics());
      if (process.env.NODE_APP_INSTANCE !== undefined) {
        // hack to deal with pm2 not doing metrics right
        app.metrics.client.register.setDefaultLabels({
          node_instance: process.env.NODE_APP_INSTANCE,
        });
      }

      new app.metrics.client.Gauge({
        name: 'pg_pool_total_count',
        help: 'total pg_pool connections',
        collect() {
          this.set(app.pg.dbSync.pool.totalCount);
        },
      });
      new app.metrics.client.Gauge({
        name: 'pg_pool_idle_count',
        help: 'idle pg_pool connections',
        collect() {
          this.set(app.pg.dbSync.pool.idleCount);
        },
      });
      new app.metrics.client.Gauge({
        name: 'pg_pool_waiting_count',
        help: 'waiting pg_pool connections',
        collect() {
          this.set(app.pg.dbSync.pool.waitingCount);
        },
      });
    }
  });

  app.setErrorHandler((error, request, reply) => {
    errorHandler(error as FastifyError, request, reply);
  });

  app.setNotFoundHandler((request, reply) => {
    notFoundHandler(request, reply);
  });

  if (config.server.slowRequestThresholdMs !== undefined) {
    const threshold = config.server.slowRequestThresholdMs;

    app.addHook('onRequest', (request, reply, done) => {
      request.slowTimer = setTimeout(() => {
        console.warn(
          `Slow request detected: ${request.method} ${request.url} — no response after ${threshold}ms`,
        );
      }, threshold);
      // A disconnect can happen while the handler is still waiting on the database.
      reply.raw.once('close', () => clearSlowTimer(request));
      done();
    });

    const clearSlowTimer = (request: { slowTimer: ReturnType<typeof setTimeout> | undefined }) => {
      clearTimeout(request.slowTimer);
      request.slowTimer = undefined;
    };

    app.addHook('onResponse', (request, _reply, done) => {
      clearSlowTimer(request);
      done();
    });

    app.addHook('onError', (request, _reply, _error, done) => {
      clearSlowTimer(request);
      done();
    });
  }

  app.register(fastifyPostgres, {
    name: 'dbSync',
    host: config.dbSync.host,
    port: config.dbSync.port,
    user: config.dbSync.user,
    database: config.dbSync.database,
    max: config.dbSync.maxConnections,
    password: config.dbSync.password,
    ssl: config.dbSync.ssl,
    application_name: config.dbSync.applicationName,
    statement_timeout: config.dbSync.statementTimeout,
    connectionTimeoutMillis: config.dbSync.connectionTimeoutMs,
    ...(config.dbSync.idleTimeoutMs !== undefined && {
      idleTimeoutMillis: config.dbSync.idleTimeoutMs,
    }),
    ...(config.dbSync.minConnections !== undefined && {
      min: config.dbSync.minConnections,
    }),
  });

  // proxies
  registerMithrilProxy(app);

  // addresses
  registerRoute(app, import('./routes/addresses/address/extended.js'));
  registerRoute(app, import('./routes/addresses/address/index.js'));
  registerRoute(app, import('./routes/addresses/address/total.js'));
  registerRoute(app, import('./routes/addresses/address/transactions.js'));
  registerRoute(app, import('./routes/addresses/address/txs.js'));
  registerRoute(app, import('./routes/addresses/address/utxos/asset.js'));
  registerRoute(app, import('./routes/addresses/address/utxos/index.js'));

  // accounts
  registerRoute(app, import('./routes/accounts/stake-address/index.js'));
  registerRoute(app, import('./routes/accounts/stake-address/addresses/assets.js'));
  registerRoute(app, import('./routes/accounts/stake-address/addresses/index.js'));
  registerRoute(app, import('./routes/accounts/stake-address/addresses/total.js'));
  registerRoute(app, import('./routes/accounts/stake-address/delegations.js'));
  registerRoute(app, import('./routes/accounts/stake-address/history.js'));
  registerRoute(app, import('./routes/accounts/stake-address/mirs.js'));
  registerRoute(app, import('./routes/accounts/stake-address/registrations.js'));
  registerRoute(app, import('./routes/accounts/stake-address/rewards.js'));
  registerRoute(app, import('./routes/accounts/stake-address/transactions.js'));
  registerRoute(app, import('./routes/accounts/stake-address/utxos.js'));
  registerRoute(app, import('./routes/accounts/stake-address/withdrawals.js'));

  // assets
  registerRoute(app, import('./routes/assets/index.js'));
  registerRoute(app, import('./routes/assets/policy/policy-id.js'));
  registerRoute(app, import('./routes/assets/asset/addresses.js'));
  registerRoute(app, import('./routes/assets/asset/history.js'));
  registerRoute(app, import('./routes/assets/asset/index.js'));
  registerRoute(app, import('./routes/assets/asset/transactions.js'));
  registerRoute(app, import('./routes/assets/asset/txs.js'));

  // blocks
  registerRoute(app, import('./routes/blocks/slot/slot-number.js'));
  registerRoute(app, import('./routes/blocks/latest/index.js'));
  registerRoute(app, import('./routes/blocks/latest/txs/index.js'));
  registerRoute(app, import('./routes/blocks/latest/txs/cbor.js'));
  registerRoute(app, import('./routes/blocks/epoch/epoch-number/slot/slot-number.js'));
  registerRoute(app, import('./routes/blocks/hash-or-number/index.js'));
  registerRoute(app, import('./routes/blocks/hash-or-number/addresses.js'));
  registerRoute(app, import('./routes/blocks/hash-or-number/txs/index.js'));
  registerRoute(app, import('./routes/blocks/hash-or-number/txs/cbor.js'));
  registerRoute(app, import('./routes/blocks/hash-or-number/previous.js'));
  registerRoute(app, import('./routes/blocks/hash-or-number/next.js'));

  // epochs
  registerRoute(app, import('./routes/epochs/latest/index.js'));
  registerRoute(app, import('./routes/epochs/latest/parameters.js'));
  registerRoute(app, import('./routes/epochs/number/index.js'));
  registerRoute(app, import('./routes/epochs/number/next.js'));
  registerRoute(app, import('./routes/epochs/number/previous.js'));
  registerRoute(app, import('./routes/epochs/number/parameters.js'));
  registerRoute(app, import('./routes/epochs/number/blocks/index.js'));
  registerRoute(app, import('./routes/epochs/number/blocks/pool-id.js'));
  registerRoute(app, import('./routes/epochs/number/stakes/index.js'));
  registerRoute(app, import('./routes/epochs/number/stakes/pool-id.js'));

  // governance
  // committee
  registerRoute(app, import('./routes/governance/committee/index.js'));
  registerRoute(app, import('./routes/governance/committee/votes.js'));
  registerRoute(app, import('./routes/governance/committee/cc-id/votes.js'));
  // tx_hash/cert_index routes
  registerRoute(app, import('./routes/governance/dreps/index.js'));
  registerRoute(app, import('./routes/governance/dreps/drep-id/index.js'));
  registerRoute(app, import('./routes/governance/dreps/drep-id/delegators.js'));
  registerRoute(app, import('./routes/governance/dreps/drep-id/metadata.js'));
  registerRoute(app, import('./routes/governance/dreps/drep-id/updates.js'));
  registerRoute(app, import('./routes/governance/dreps/drep-id/votes.js'));
  registerRoute(app, import('./routes/governance/proposals/index.js'));
  registerRoute(app, import('./routes/governance/proposals/tx-hash/cert-index/index.js'));
  registerRoute(app, import('./routes/governance/proposals/tx-hash/cert-index/metadata.js'));
  registerRoute(app, import('./routes/governance/proposals/tx-hash/cert-index/parameters.js'));
  registerRoute(app, import('./routes/governance/proposals/tx-hash/cert-index/votes.js'));
  registerRoute(app, import('./routes/governance/proposals/tx-hash/cert-index/withdrawals.js'));
  // gov_action_id routes
  registerRoute(app, import('./routes/governance/proposals/gov-action-id/index.js'));
  registerRoute(app, import('./routes/governance/proposals/gov-action-id/metadata.js'));
  registerRoute(app, import('./routes/governance/proposals/gov-action-id/withdrawals.js'));
  registerRoute(app, import('./routes/governance/proposals/gov-action-id/parameters.js'));
  registerRoute(app, import('./routes/governance/proposals/gov-action-id/votes.js'));
  // health
  registerRoute(app, import('./routes/health/index.js'));
  registerRoute(app, import('./routes/health/clock.js'));

  // ledger
  registerRoute(app, import('./routes/ledger/index.js'));

  // metadata
  registerRoute(app, import('./routes/metadata/txs/labels/label/cbor.js'));
  registerRoute(app, import('./routes/metadata/txs/labels/label/index.js'));
  registerRoute(app, import('./routes/metadata/txs/labels.js'));

  // network
  registerRoute(app, import('./routes/network/index.js'));
  registerRoute(app, import('./routes/network/eras.js'));

  // nutlink
  registerRoute(app, import('./routes/nutlink/address/index.js'));
  registerRoute(app, import('./routes/nutlink/address/tickers/index.js'));
  registerRoute(app, import('./routes/nutlink/address/tickers/ticker.js'));
  registerRoute(app, import('./routes/nutlink/tickers/ticker.js'));

  // pools
  registerRoute(app, import('./routes/pools/index.js'));
  registerRoute(app, import('./routes/pools/extended.js'));
  registerRoute(app, import('./routes/pools/retiring.js'));
  registerRoute(app, import('./routes/pools/retired.js'));
  registerRoute(app, import('./routes/pools/pool-id/index.js'));
  registerRoute(app, import('./routes/pools/pool-id/blocks.js'));
  registerRoute(app, import('./routes/pools/pool-id/delegators.js'));
  registerRoute(app, import('./routes/pools/pool-id/history.js'));
  registerRoute(app, import('./routes/pools/pool-id/metadata.js'));
  registerRoute(app, import('./routes/pools/pool-id/relays.js'));
  registerRoute(app, import('./routes/pools/pool-id/updates.js'));
  registerRoute(app, import('./routes/pools/pool-id/votes.js'));

  // root
  registerRoute(app, import('./routes/root/index.js'));

  // scripts
  registerRoute(app, import('./routes/scripts/index.js'));
  registerRoute(app, import('./routes/scripts/script_hash/index.js'));
  registerRoute(app, import('./routes/scripts/script_hash/cbor.js'));
  registerRoute(app, import('./routes/scripts/script_hash/json.js'));
  registerRoute(app, import('./routes/scripts/script_hash/redeemers.js'));
  registerRoute(app, import('./routes/scripts/script_hash/utxos.js'));
  registerRoute(app, import('./routes/scripts/datum/datum-hash/index.js'));
  registerRoute(app, import('./routes/scripts/datum/datum-hash/cbor.js'));

  // txs
  registerRoute(app, import('./routes/txs/hash/index.js'));
  registerRoute(app, import('./routes/txs/hash/delegations.js'));
  registerRoute(app, import('./routes/txs/hash/mirs.js'));
  registerRoute(app, import('./routes/txs/hash/pool-retires.js'));
  registerRoute(app, import('./routes/txs/hash/pool-updates.js'));
  registerRoute(app, import('./routes/txs/hash/redeemers.js'));
  registerRoute(app, import('./routes/txs/hash/stakes.js'));
  registerRoute(app, import('./routes/txs/hash/utxos.js'));
  registerRoute(app, import('./routes/txs/hash/withdrawals.js'));
  registerRoute(app, import('./routes/txs/hash/metadata/index.js'));
  registerRoute(app, import('./routes/txs/hash/metadata/cbor.js'));
  registerRoute(app, import('./routes/txs/hash/required-signers.js'));
  registerRoute(app, import('./routes/txs/hash/cbor.js'));

  // utils
  registerRoute(app, import('./routes/utils/addresses/xpub/xpub/role/index.js'));

  const stop = () => {
    app.close();

    console.info('Server stopped');
    process.exit(0);
  };

  process.on('SIGINT', stop);
  app.addHook('onClose', async () => {
    process.off('SIGINT', stop);
  });

  return app;
};

export default start;
