import axios, { AxiosInstance } from 'axios'
import type {
  GenvoiceAccount,
  GenvoiceLanguage,
  GenvoiceModel,
  GenvoiceTask,
  GenvoiceVoice,
  VoiceSettings
} from '../../shared/types'
import { sleep, withRateLimitRetry, type RateLimitOptions } from './rateLimit'

export type { RateLimitOptions }

// Toàn bộ call tới GenVoice API tập trung ở đây — xem CLAUDE.md mục 2 & 7
// cho danh sách endpoint đã xác nhận bằng request thật.
//
// Vibi (vibi.pro) chạy CÙNG backend với GenVoice: docs giống hệt (cùng path,
// body, response, header `xi-api-key`), web của họ tự gọi `https://api.<host>`
// — đọc từ chunk docs JS 2026-12-13. Nên dùng chung module này, chỉ khác base
// URL + API key (key tài khoản Vibi riêng, không dùng chung với GenVoice).
export type GenvoiceCompatibleProvider = 'genvoice' | 'vibi'

const BASE_URLS: Record<GenvoiceCompatibleProvider, string> = {
  genvoice: process.env.GENVOICE_BASE_URL ?? 'https://api.genvoice.pro',
  vibi: process.env.VIBI_BASE_URL ?? 'https://api.vibi.pro'
}

export interface GenvoiceAuth {
  apiKey: string
  baseUrl: string
}

export function genvoiceAuth(provider: GenvoiceCompatibleProvider, apiKey: string): GenvoiceAuth {
  return { apiKey, baseUrl: BASE_URLS[provider] }
}

export class GenvoiceApiError extends Error {
  constructor(
    message: string,
    public status?: number,
    public body?: unknown,
    public headers?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'GenvoiceApiError'
  }
}

function client(auth: GenvoiceAuth): AxiosInstance {
  return axios.create({
    baseURL: auth.baseUrl,
    headers: { 'xi-api-key': auth.apiKey },
    timeout: 30_000
  })
}

function unwrap<T>(promise: Promise<{ data: T }>): Promise<T> {
  return promise
    .then((res) => res.data)
    .catch((err) => {
      if (axios.isAxiosError(err)) {
        const body = err.response?.data
        const code =
          body && typeof body === 'object' && 'error' in body ? String((body as any).error) : ''
        // Theo docs: lỗi 5xx có thêm field `message` mô tả (vd. error
        // `provider_under_maintenance`) — ghép vào để user đọc được.
        const detail =
          body && typeof body === 'object' && typeof (body as any).message === 'string'
            ? (body as any).message
            : ''
        const message =
          (code && detail && detail !== code ? `${code}: ${detail}` : code || detail) || err.message
        throw new GenvoiceApiError(
          message,
          err.response?.status,
          body,
          err.response?.headers as Record<string, unknown> | undefined
        )
      }
      throw err
    })
}

// CONFIRMED (user báo lỗi thật 2026-09-23): chạy batch dài (~40 item) thì
// server trả lỗi `rate_limit_exceeded`. ASSUMPTION: HTTP status là 429 —
// chưa bắt được status thật, nên nhận diện theo cả status lẫn nội dung lỗi.
export function isRateLimitError(err: unknown): boolean {
  if (!(err instanceof GenvoiceApiError)) return false
  return err.status === 429 || /rate.?limit/i.test(err.message)
}

// GET /v1/auth/me — CONFIRMED
export async function getAccount(auth: GenvoiceAuth): Promise<GenvoiceAccount> {
  return unwrap(client(auth).get<GenvoiceAccount>('/v1/auth/me'))
}

// GET /v1/models — CONFIRMED
export async function listModels(auth: GenvoiceAuth): Promise<GenvoiceModel[]> {
  return unwrap(client(auth).get<GenvoiceModel[]>('/v1/models'))
}

// GET /v1/languages — CONFIRMED
export async function listLanguages(auth: GenvoiceAuth): Promise<GenvoiceLanguage[]> {
  return unwrap(client(auth).get<GenvoiceLanguage[]>('/v1/languages'))
}

// GET /v1/default-voices — CONFIRMED. Response: { voices: [...] }
export async function listDefaultVoices(auth: GenvoiceAuth): Promise<GenvoiceVoice[]> {
  const data = await unwrap(client(auth).get<{ voices: any[] }>('/v1/default-voices'))
  return data.voices.map((v) => ({ ...v, engine: 'elevenlabs' as const }))
}

export interface ListSharedVoicesParams {
  // CONFIRMED: /v1/shared-voices có phân trang thật (page_size tối đa 100,
  // page 0-indexed cho ra kết quả khác nhau) — không phải trả hết 1 lần.
  search?: string // CONFIRMED: server tự search theo cả name/description LẪN voice_id, không cần tự tải hết về rồi filter client-side.
  page?: number
  pageSize?: number // max 100 — server trả lỗi 400 "invalid_page_size" nếu vượt
}

// GET /v1/shared-voices — CONFIRMED có phân trang (`has_more`) + hỗ trợ
// `search` server-side. KHÔNG gọi không tham số để "tải hết thư viện" (chỉ
// ra trang đầu, gây hiểu nhầm là thư viện chỉ có vài chục voice — xem
// CLAUDE.md mục 7). Luôn truyền `search` khi user gõ tìm kiếm.
export async function listSharedVoices(
  auth: GenvoiceAuth,
  params: ListSharedVoicesParams = {}
): Promise<{ voices: GenvoiceVoice[]; hasMore: boolean }> {
  const data = await unwrap(
    client(auth).get<{ voices: any[]; has_more: boolean }>('/v1/shared-voices', {
      params: {
        search: params.search || undefined,
        page: params.page,
        page_size: params.pageSize ?? 100
      }
    })
  )
  return {
    voices: data.voices.map((v) => ({ ...v, engine: 'elevenlabs' as const })),
    hasMore: data.has_more
  }
}

// GET /v1/minimax/voices — CONFIRMED. Response: { voices: [...] }
export async function listMinimaxVoices(auth: GenvoiceAuth): Promise<GenvoiceVoice[]> {
  const data = await unwrap(client(auth).get<{ voices: any[] }>('/v1/minimax/voices'))
  return data.voices.map((v) => ({ ...v, engine: 'minimax' as const }))
}

export interface SubmitTtsParams {
  voiceId: string
  text: string
  modelId: string
  languageCode: string
  voiceSettings?: VoiceSettings
}

// POST /v1/text-to-speech/{voiceId} — CONFIRMED, trả 202 { id, status: 'pending' }
export async function submitTextToSpeech(
  auth: GenvoiceAuth,
  params: SubmitTtsParams,
  opts: RateLimitOptions = {}
): Promise<{ id: string; status: string }> {
  const body: Record<string, unknown> = {
    text: params.text,
    model_id: params.modelId,
    language_code: params.languageCode
  }
  // CONFIRMED 2026-09-15: server có áp dụng voice_settings thật — test với
  // speed=0.7 cho cùng 1 đoạn text, duration audio tăng từ 5.64s lên 7.97s
  // (tỉ lệ ~1.41, khớp gần đúng với 1/0.7 ≈ 1.43). Xem CLAUDE.md mục 6.
  if (params.voiceSettings && params.modelId === 'eleven_v3') {
    // Theo docs GenVoice/Vibi: eleven_v3 chỉ nhận stability 0 / 0.5 / 1.0
    // (creative / natural / robust) + speed, không dùng similarity/style/
    // speaker_boost — làm tròn stability về mức gần nhất, bỏ field còn lại.
    // ASSUMPTION: chưa test thật server có báo lỗi nếu gửi thừa hay không.
    const s = params.voiceSettings.stability / 100
    body.voice_settings = {
      stability: s < 0.25 ? 0 : s < 0.75 ? 0.5 : 1,
      speed: params.voiceSettings.speed
    }
  } else if (params.voiceSettings) {
    body.voice_settings = {
      stability: params.voiceSettings.stability / 100,
      similarity_boost: params.voiceSettings.similarity_boost / 100,
      style: params.voiceSettings.style / 100,
      use_speaker_boost: params.voiceSettings.use_speaker_boost,
      speed: params.voiceSettings.speed
    }
  }
  return withRateLimitRetry(
    () =>
      unwrap(
        client(auth).post<{ id: string; status: string }>(
          `/v1/text-to-speech/${encodeURIComponent(params.voiceId)}`,
          body
        )
      ),
    isRateLimitError,
    opts
  )
}

// GET /v1/history/{id} — CONFIRMED, dùng chung cho text-to-speech/voice-changer/speech-to-text
export async function getTask(auth: GenvoiceAuth, taskId: string): Promise<GenvoiceTask> {
  return unwrap(client(auth).get<GenvoiceTask>(`/v1/history/${encodeURIComponent(taskId)}`))
}

export interface PollOptions extends RateLimitOptions {
  intervalMs?: number
  timeoutMs?: number
}

// Poll GET /v1/history/{id} cho tới khi completed/failed hoặc hết timeout.
// ASSUMPTION: chưa quan sát được status 'failed' thật — coi mọi status khác
// pending/processing là kết thúc (completed hoặc lỗi) để không loop vô hạn.
export async function pollTaskUntilDone(
  auth: GenvoiceAuth,
  taskId: string,
  opts: PollOptions = {}
): Promise<GenvoiceTask> {
  const intervalMs = opts.intervalMs ?? 1500
  const timeoutMs = opts.timeoutMs ?? 120_000
  const start = Date.now()
  // Thời gian đợi rate limit không tính vào timeout — task vẫn đang chạy
  // bình thường trên server, chỉ là app tạm không được hỏi trạng thái.
  let rateLimitWaitedMs = 0
  for (;;) {
    if (opts.signal?.aborted) {
      throw new GenvoiceApiError('Batch job stopped by user')
    }
    const task = await withRateLimitRetry(() => getTask(auth, taskId), isRateLimitError, {
      signal: opts.signal,
      onRateLimited: (waitMs) => {
        rateLimitWaitedMs += waitMs
        opts.onRateLimited?.(waitMs)
      }
    })
    if (task.status !== 'pending' && task.status !== 'processing') {
      return task
    }
    if (Date.now() - start - rateLimitWaitedMs > timeoutMs) {
      throw new GenvoiceApiError(`Task ${taskId} timed out after ${timeoutMs}ms while polling`)
    }
    await sleep(intervalMs, opts.signal)
  }
}
