import sharp from 'sharp'
import { AppError } from '@/src/server/lib/errors'
import {
  isCertificateRenderingEnabled,
  MAX_RENDER_JOBS,
  MAX_RENDER_PIXELS_IN_FLIGHT,
  MAX_RENDER_QUEUE,
  MAX_TEMPLATE_PIXELS,
  RENDER_WAIT_MS,
} from './limits'

// libvips keeps an operation cache and a thread pool per process. A 600 DPI
// composition is ~35 MP; two concurrent renders can exceed the 2 GB Fluid
// instance even though one render fits. Serialise the heavy work and keep the
// cache small so repeated renders do not retain decoded masters indefinitely.
sharp.concurrency(1)
sharp.cache({ memory: 64, files: 0, items: 32 })

type Waiter = {
  pixels: number
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class RenderLimiter {
  private activePixels = 0
  private activeJobs = 0
  private queue: Waiter[] = []

  constructor(
    private readonly maxPixels = MAX_RENDER_PIXELS_IN_FLIGHT,
    private readonly maxJobs = MAX_RENDER_JOBS,
    private readonly maxQueue = MAX_RENDER_QUEUE,
    private readonly waitMs = RENDER_WAIT_MS
  ) {}

  private canStart(pixels: number) {
    return this.activeJobs < this.maxJobs && this.activePixels + pixels <= this.maxPixels
  }

  private start(pixels: number) {
    this.activePixels += pixels
    this.activeJobs += 1
  }

  private finish(pixels: number) {
    this.activePixels -= pixels
    this.activeJobs -= 1
    this.drain()
  }

  private drain() {
    while (this.queue.length && this.canStart(this.queue[0].pixels)) {
      const waiter = this.queue.shift()!
      clearTimeout(waiter.timer)
      this.start(waiter.pixels)
      waiter.resolve()
    }
  }

  private acquire(pixels: number) {
    if (this.canStart(pixels)) {
      this.start(pixels)
      return Promise.resolve()
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new AppError('RENDER_BUSY', 'Certificate rendering is busy. Please retry shortly.', 429))
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        pixels,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.queue = this.queue.filter((entry) => entry !== waiter)
          reject(new AppError('RENDER_BUSY', 'Certificate rendering is busy. Please retry shortly.', 429))
        }, this.waitMs),
      }
      this.queue.push(waiter)
    })
  }

  async run<T>(pixels: number, task: () => Promise<T>): Promise<T> {
    if (!isCertificateRenderingEnabled()) {
      throw new AppError('RENDER_NOT_QUALIFIED', 'Certificate document rendering is awaiting runtime qualification.', 503)
    }
    if (!Number.isInteger(pixels) || pixels <= 0) {
      throw new AppError('RENDER_INVALID', 'Certificate render dimensions are invalid.', 422)
    }
    if (pixels > MAX_TEMPLATE_PIXELS) {
      throw new AppError(
        'RENDER_TOO_LARGE',
        `Certificate artwork is ${pixels.toLocaleString('en-US')} pixels; the render limit is ${MAX_TEMPLATE_PIXELS.toLocaleString('en-US')}.`,
        413
      )
    }
    if (pixels > this.maxPixels) {
      throw new AppError('RENDER_TOO_LARGE', 'Certificate render exceeds the in-flight pixel budget.', 413)
    }
    await this.acquire(pixels)
    try {
      return await task()
    } finally {
      this.finish(pixels)
    }
  }

  stats() {
    return { activePixels: this.activePixels, activeJobs: this.activeJobs, queued: this.queue.length }
  }
}

export const certificateRenderLimiter = new RenderLimiter()

export function certificateRenderPixels(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new AppError('RENDER_INVALID', 'Certificate render dimensions are invalid.', 422)
  }
  return width * height
}

export async function withCertificateRenderSlot<T>(width: number, height: number, task: () => Promise<T>) {
  return certificateRenderLimiter.run(certificateRenderPixels(width, height), task)
}
