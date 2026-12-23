import { type ClickHouseClient, createClient } from '@clickhouse/client';
import { envStr } from '@tomato/shared';

export type { ClickHouseClient } from '@clickhouse/client';

export const createClickHouse = (): ClickHouseClient =>
  createClient({
    url: envStr('CLICKHOUSE_URL'),
    username: process.env.CLICKHOUSE_USER ?? 'default',
    password: process.env.CLICKHOUSE_PASSWORD ?? '',
    database: process.env.CLICKHOUSE_DB ?? 'default',
    request_timeout: 10_000,
    clickhouse_settings: { output_format_json_quote_64bit_integers: 0 },
  });
