/**
 * The sound device, behind an interface. Hardware comes last: the real
 * source is a stub that says so, and every caller treats "unknown" levels as
 * "keep recording" (no silence stop, no console-off discard).
 */

export interface DeviceInfo {
    name: string
    channels: number
    running: boolean
}

export interface SoundSource {
    /** The device as the system sees it, or null when it cannot tell. */
    deviceInfo(): Promise<DeviceInfo | null>
    /** Peak level per channel (0..1, linear) since the last call; null when unknown. */
    levels(): Promise<number[] | null>
    /** Capture `ms` of audio; peak per channel (0 = digital silence); null when it cannot. */
    testCapture(ms: number): Promise<number[] | null>
}

/** Below this peak a channel counts as silent (about −60 dBFS). */
export const SILENCE_PEAK = 0.001

export class UnavailableSoundSource implements SoundSource {
    readonly reason = "not implemented on this machine"
    async deviceInfo(): Promise<DeviceInfo | null> {
        return null
    }
    async levels(): Promise<number[] | null> {
        return null
    }
    async testCapture(): Promise<number[] | null> {
        return null
    }
}

/** For tests and the --fake run: silence or a tone per channel, switchable. */
export class FakeSoundSource implements SoundSource {
    /** Peak per channel; 0 = digital silence. */
    peaks: number[]
    running = true

    constructor(
        public name: string,
        channels: number,
        tone = 0,
    ) {
        this.peaks = Array.from({ length: channels }, () => tone)
    }

    setAll(peak: number): void {
        this.peaks = this.peaks.map(() => peak)
    }

    async deviceInfo(): Promise<DeviceInfo | null> {
        return { name: this.name, channels: this.peaks.length, running: this.running }
    }
    async levels(): Promise<number[] | null> {
        return [...this.peaks]
    }
    async testCapture(): Promise<number[] | null> {
        return this.running ? [...this.peaks] : null
    }
}
