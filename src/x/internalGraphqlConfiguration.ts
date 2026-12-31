import { errorText } from "../utils/errorText";
import { isObject } from "../utils/isObject";
import { parseTransactionPairs, type TransactionPair } from "./clientTransactionId";

const API_DOCUMENT_URL =
  "https://raw.githubusercontent.com/fa0311/TwitterInternalAPIDocument/refs/heads/develop/docs/json/API.json";
const TRANSACTION_PAIRS_URL =
  "https://raw.githubusercontent.com/fa0311/x-client-transaction-pair-dict/refs/heads/main/pair.json";

export const OPERATION_NAMES = ["UserTweetsAndReplies", "TweetResultByRestId"] as const;
export type OperationName = (typeof OPERATION_NAMES)[number];

export interface InternalGraphqlOperation {
  queryId: string;
  features: Record<string, boolean>;
}

export interface InternalGraphqlConfiguration {
  operations: Record<OperationName, InternalGraphqlOperation>;
  pairs: TransactionPair[];
}

type ReferenceSource = "x_internal_api_document" | "x_transaction_pairs";

export interface ExchangeRecorder {
  (exchange: {
    source: ReferenceSource;
    occurredAt: string;
    method: string;
    url: string;
    responseStatus: number | null;
    responseText: string | null;
    error: string | null;
  }): void;
}

/**
 * query ID と feature 一覧、transaction ID の素材を外部リポジトリから取得し、TTL 付きでキャッシュする。
 * X 側の変更に追従できるよう、失敗時は前回の値を使い続けて次回また取り直す。
 */
export class InternalGraphqlConfigurationProvider {
  private cached: { value: InternalGraphqlConfiguration; loadedAtMs: number } | null = null;
  private inflight: Promise<InternalGraphqlConfiguration> | null = null;

  constructor(
    private readonly recordExchange: ExchangeRecorder,
    private readonly ttlMs = 6 * 60 * 60_000,
    private readonly fetchImplementation: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<InternalGraphqlConfiguration> {
    if (this.cached !== null && this.now() - this.cached.loadedAtMs < this.ttlMs) {
      return this.cached.value;
    }
    if (this.inflight === null) {
      this.inflight = loadInternalGraphqlConfiguration(
        this.recordExchange,
        this.fetchImplementation,
      )
        .then((value) => {
          this.cached = { value, loadedAtMs: this.now() };
          return value;
        })
        .catch((error: unknown) => {
          if (this.cached !== null) {
            this.cached = { value: this.cached.value, loadedAtMs: this.now() };
            return this.cached.value;
          }
          throw error;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return await this.inflight;
  }
}

export async function loadInternalGraphqlConfiguration(
  recordExchange: ExchangeRecorder,
  fetchImplementation: typeof fetch = fetch,
): Promise<InternalGraphqlConfiguration> {
  const apiDocument = await fetchSource(
    recordExchange,
    fetchImplementation,
    "x_internal_api_document",
    API_DOCUMENT_URL,
  );
  const transactionPairs = await fetchSource(
    recordExchange,
    fetchImplementation,
    "x_transaction_pairs",
    TRANSACTION_PAIRS_URL,
  );
  const document = JSON.parse(apiDocument) as unknown;
  const operations = Object.fromEntries(
    OPERATION_NAMES.map((name) => [name, readOperation(document, name)]),
  ) as Record<OperationName, InternalGraphqlOperation>;
  return { operations, pairs: parseTransactionPairs(JSON.parse(transactionPairs)) };
}

async function fetchSource(
  recordExchange: ExchangeRecorder,
  fetchImplementation: typeof fetch,
  source: ReferenceSource,
  url: string,
): Promise<string> {
  const occurredAt = new Date().toISOString();
  let status: number | null = null;
  let responseText: string | null = null;
  let error: string | null = null;
  try {
    const response = await fetchImplementation(url, { signal: AbortSignal.timeout(20_000) });
    status = response.status;
    responseText = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return responseText;
  } catch (failure) {
    error = errorText(failure);
    throw failure;
  } finally {
    recordExchange({
      source,
      occurredAt,
      method: "GET",
      url,
      responseStatus: status,
      responseText,
      error,
    });
  }
}

function readOperation(document: unknown, name: OperationName): InternalGraphqlOperation {
  if (!isObject(document) || !isObject(document.graphql) || !isObject(document.graphql[name])) {
    throw new Error(`${name}がAPI文書にありません`);
  }
  const operation = document.graphql[name];
  if (
    typeof operation.queryId !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(operation.queryId) ||
    !isObject(operation.features)
  ) {
    throw new Error(`${name}のAPI文書形式が不正です`);
  }
  const entries = Object.entries(operation.features);
  if (!entries.every((entry): entry is [string, boolean] => typeof entry[1] === "boolean")) {
    throw new Error(`${name}のfeatures形式が不正です`);
  }
  return { queryId: operation.queryId, features: Object.fromEntries(entries) };
}
