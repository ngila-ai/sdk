export type JsonValue = string | number | boolean | null | JsonValue[] | { [name: string]: JsonValue };
export type ChoiceCriteria = Record<string, JsonValue>;
export type ScoreCriteria = JsonValue[];
export type NoulCriteria = { true?: JsonValue; false?: JsonValue };
export interface ChoiceQuestion { type: 'choice'; instructions: JsonValue; criteria: ChoiceCriteria }
export interface ScoreQuestion { type: 'score'; instructions: JsonValue; criteria: ScoreCriteria }
export interface NoulQuestion { type: 'noul'; instructions: JsonValue; criteria?: NoulCriteria }
export interface BoxQuestion { type: 'box'; instructions: JsonValue }
export interface SpanQuestion { type: 'span'; instructions: string | JsonValue[] | Record<string, JsonValue> }
export interface SpanMatch { path: string; start: number; end: number; text: string; confidence: number }
export interface SpanResponse { type: 'span'; spans: SpanMatch[]; confidence: number }
export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion | BoxQuestion | SpanQuestion;
export type Questions = Record<string, Question>;
export type ImageFormat = 'png' | 'jpg';
export type AudioFormat = 'wav' | 'flac' | 'mp3';
export type VideoFormat = 'mp4' | 'mov' | 'webm' | 'mkv';
export type Asset = { type: 'image'; format: ImageFormat; data_base64: string } | { type: 'audio'; format: AudioFormat; data_base64: string } | { type: 'video'; format: VideoFormat; data_base64: string };
/** A path or an http(s) URL (read or downloaded by the client), or the file bytes. */
export type MediaSource = string | URL | Uint8Array | ArrayBuffer;
export interface BoxCoordinates { top: number; left: number; bottom: number; right: number }
export type Probabilities = Record<string, number>;
export interface ChoiceResponse { type: 'choice'; choice: string; probabilities: Probabilities; confidence: number }
export interface ScoreResponse { type: 'score'; score: number; legend: Record<string,JsonValue>; probabilities: Probabilities; confidence: number }
export interface NoulResponse { type: 'noul'; noul: number; probabilities: Probabilities; confidence: number }
export interface BoxResponse { type: 'box'; box: BoxCoordinates; confidence: number }
export type Answer = NoulResponse | ChoiceResponse | ScoreResponse | BoxResponse | SpanResponse;
export interface SystemOneRequest { model?: 'ngila-judge'; state: JsonValue; questions: Questions; assets?: Record<string, Asset | Promise<Asset> | MediaSource> }
export interface Usage { input_tokens: number; output_tokens: number }
export interface SystemOneResult { id: string; model: string; answers: Record<string, Answer>; usage: Usage }
export interface ModelCard { id: string; object: 'model' }
export interface Models { object: 'list'; data: ModelCard[] }
export interface RequestOptions {
  signal?: AbortSignal;
  /** Session or account ID; requests sharing it reuse cached state on the same replica. */
  affinity?: string;
}
export interface NgilaClientConfig { apiKey?: string; baseURL?: string; timeout?: number }
export class NgilaClient {
  constructor(config?: NgilaClientConfig);
  models(options?: RequestOptions): Promise<Models>;
  systemOne(body: SystemOneRequest, options?: RequestOptions): Promise<SystemOneResult>;
  request(path: string, body?: unknown, options?: RequestOptions): Promise<unknown>;
}
export function noul(instructions: JsonValue, criteria?: NoulCriteria): NoulQuestion;
export function choice(instructions: JsonValue, criteria: ChoiceCriteria | string[]): ChoiceQuestion;
export function score(instructions: JsonValue, criteria: ScoreCriteria): ScoreQuestion;
export function span(instructions: SpanQuestion['instructions']): SpanQuestion;
export function box(instructions: JsonValue): BoxQuestion;
/** Options for image(), audio(), video() and asset(). prepare (default true) converts a file the API would not accept; false sends the bytes exactly as given. */
export interface PrepareOptions { format?: string; prepare?: boolean }
export function image(bytes: Uint8Array | ArrayBuffer, format: ImageFormat): Asset;
export function image(source: MediaSource, options?: PrepareOptions): Promise<Asset>;
export function audio(bytes: Uint8Array | ArrayBuffer, format: AudioFormat): Asset;
export function audio(source: MediaSource, options?: PrepareOptions): Promise<Asset>;
export function video(bytes: Uint8Array | ArrayBuffer, format: VideoFormat): Asset;
export function video(source: MediaSource, options?: PrepareOptions): Promise<Asset>;
export function asset(source: MediaSource, type?: Asset['type'], options?: PrepareOptions): Promise<Asset>;
export function text(source: string | URL | Uint8Array | ArrayBuffer): Promise<string>;
export function readSource(source: MediaSource, limit?: number): Promise<Uint8Array>;
export function sniff(bytes: Uint8Array): [Asset['type'], string] | null;
export function imageSize(bytes: Uint8Array): [number, number] | null;
export const FILE_LIMIT: number;
export const REQUEST_LIMIT: number;
export const INPUT_LIMIT: number;
export const LIMITS: { image: { minSide: number; maxSide: number; minPixels: number; maxPixels: number; readPixels: number }; audio: { seconds: [number, number]; rates: [number, number] }; video: { seconds: [number, number]; minSide: number; maxSide: number; maxPixels: number; maxFps: number; codecs: string[]; count: number } };

export class NgilaError extends Error {}
export class APIError extends NgilaError { status: number; code?: string; param?: string }
export class APIConnectionError extends NgilaError {}
export class APITimeoutError extends APIConnectionError {}
export class APIUserAbortError extends APIConnectionError {}
export class AuthenticationError extends APIError {}
export class BadRequestError extends APIError {}
export class InsufficientCreditError extends APIError {}
export class PermissionDeniedError extends APIError {}
export class NotFoundError extends APIError {}
export class PayloadTooLargeError extends APIError {}
export class RateLimitError extends APIError {}
export class UnprocessableEntityError extends APIError {}
export class InternalServerError extends APIError {}
