export { buildBasicAuthHeader } from './auth.js';
export {
  DEFAULT_LIST_PAGE_SIZE,
  MAX_LAST_MODIFIED_WINDOW_MS,
  MetrcClient,
  type MetrcClientConfig,
  sliceWindow,
} from './client.js';
export {
  classifyStatus,
  classifyTransportError,
  readErrorCode,
  readMetrcFailureKind,
  type MetrcFailureKind,
} from './errors.js';
export {
  HttpClient,
  type HttpClientConfig,
  type HttpDispatcher,
  type HttpMethod,
  type HttpRequest,
  type HttpResponse,
} from './http.js';
export { createUndiciDispatcher, type UndiciDispatcherConfig } from './undici-dispatcher.js';
export type {
  CreateReceiptInput,
  CreateReceiptOutcome,
  GetReceiptInput,
  ListActiveReceiptsInput,
  ListReceiptsInput,
  MetrcReceiptListState,
  MetrcReceipt,
  MetrcReceiptTransaction,
  MetrcSalesCustomerType,
  MetrcTransactionLine,
  MetrcUnitOfMeasure,
} from './types.js';
