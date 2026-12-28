import fs, { unlinkSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

export const AUDIO_EXTENSIONS = ['wav', 'mp3', 'ogg', 'flac', 'm4a', 'aac', 'aif', 'aiff', 'opus']

// Asinhrono (F2): 50-90 MB WAV sinhrono bi ustavil tick enginea na glavnem procesu. Pogled na isti
// pomnilnik, ne kopija: datoteka je bila sicer med nalaganjem v pomnilniku dvakrat
async function readBytes(file: string): Promise<Uint8Array> {
  const buf = await fs.promises.readFile(file)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

export async function loadAudioFile(filePath: string): Promise<{ filePath: string; data: Uint8Array } | null> {
  // Only audio files: the path can come from a show file or the dev bridge
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  if (!AUDIO_EXTENSIONS.includes(ext)) return null
  // Check if already WAV — skip conversion
  const isWav = filePath.toLowerCase().endsWith('.wav')

  if (!isWav) {
    // Convert to WAV via macOS afconvert — handles MP3, AAC, FLAC, AIFF, etc.
    const tmpPath = join(tmpdir(), `tl_${Date.now()}_${Math.random().toString(36).slice(2)}.wav`)
    try {
      await execFileAsync('/usr/bin/afconvert', [
        '-f', 'WAVE',   // output format: WAV
        '-d', 'LEI16',  // 16-bit little-endian PCM (preserves original sample rate)
        filePath,
        tmpPath,
      ])
      return { filePath, data: await readBytes(tmpPath) }
    } catch (e) {
      console.error('[main] afconvert error:', e)
      return null
    } finally {
      if (existsSync(tmpPath)) { try { unlinkSync(tmpPath) } catch {} }
    }
  }

  try {
    return { filePath, data: await readBytes(filePath) }
  } catch (e) {
    console.error('[main] audio read error:', e)
    return null
  }
}
