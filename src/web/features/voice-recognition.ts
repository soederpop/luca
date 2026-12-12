import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema, FeatureEventsSchema } from '../../schemas/base.js'
import { Feature } from "../../feature.js";
import { type ContainerContext } from '../container.js'

export const VoiceRecognitionOptionsSchema = FeatureOptionsSchema.extend({
  language: z.string().optional().describe('BCP 47 language code for recognition (e.g. en-US)'),
  continuous: z.boolean().optional().describe('Whether to continuously listen for speech'),
  autoListen: z.boolean().optional().describe('Whether to automatically start listening on creation'),
})

export const VoiceRecognitionStateSchema = FeatureStateSchema.extend({
  listening: z.boolean().describe('Whether the recognizer is currently listening'),
  transcript: z.string().describe('Accumulated final transcript text'),
})

export type VoiceRecognitionOptions = z.infer<typeof VoiceRecognitionOptionsSchema>
export type VoiceRecognitionState = z.infer<typeof VoiceRecognitionStateSchema>

export const VoiceRecognitionEventsSchema = FeatureEventsSchema.extend({
  result: z.tuple([
    z.object({
      finalTranscript: z.string().describe('Accumulated final transcript text'),
      interimTranscript: z.string().describe('Current interim transcript text'),
    }).describe('Recognition result payload'),
  ]).describe('Fires when speech recognition produces a result'),
  error: z.tuple([z.string().describe('Error message from the recognizer')]).describe('Fires when speech recognition encounters an error'),
  end: z.tuple([]).describe('Fires when speech recognition ends'),
  start: z.tuple([]).describe('Fires when speech recognition starts listening'),
  stop: z.tuple([]).describe('Fires when speech recognition is manually stopped'),
  abort: z.tuple([]).describe('Fires when speech recognition is aborted'),
}).describe('VoiceRecognition events')

/**
 * Speech-to-text recognition using the Web Speech API (SpeechRecognition).
 *
 * Wraps the browser's built-in speech recognition, supporting continuous
 * listening, interim results, and language selection. Recognized text is
 * accumulated in state and emitted as events for real-time transcription UIs.
 *
 * @extends Feature
 *
 * @example
 * ```typescript
 * const voice = container.feature('voice', { continuous: true, autoListen: true })
 *
 * voice.on('result', ({ finalTranscript }) => {
 *   console.log('Heard:', finalTranscript)
 * })
 *
 * // Or start manually
 * voice.start()
 * ```
 */
export class VoiceRecognition<T extends VoiceRecognitionState = VoiceRecognitionState, K extends VoiceRecognitionOptions = VoiceRecognitionOptions> extends Feature<T, K> {
  // @ts-ignore-next-line
  private recognition: SpeechRecognition | null = null;

  static override stateSchema = VoiceRecognitionStateSchema
  static override optionsSchema = VoiceRecognitionOptionsSchema
  static override eventsSchema = VoiceRecognitionEventsSchema
  static override shortcut = "features.voice" as const
  static override stability = 'experimental' as const
  static override category = 'media-browser' as const

  static { Feature.register(this as any, 'voice') }

  constructor(options: K, context: ContainerContext) {
    super(options, context);

    this.state.set("listening", false);
    this.state.set("transcript", "");

    if (!('webkitSpeechRecognition' in window)) {
      throw new Error('Voice recognition is not supported in this browser.');
    }

    // @ts-ignore-next-line
    this.recognition = new webkitSpeechRecognition();
    this.recognition.lang = this.options.language || "en-US";
    this.recognition.continuous = this.options.continuous || false;
    this.recognition.interimResults = true;

    this.recognition.onresult = (event: any) => {
      let interimTranscript = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          this.state.set("transcript", this.state.get("transcript") + transcript);
        } else {
          interimTranscript += transcript;
        }
      }
      this.emit("result", {
        finalTranscript: this.state.get("transcript"),
        interimTranscript
      });
    };

    this.recognition.onerror = (event: any) => {
      this.emit("error", event.error);
    };

    this.recognition.onend = () => {
      this.state.set("listening", false);
      this.emit("end");
    };
    
    if (options?.autoListen) {
      this.start()
    }
  }

  /** Whether the speech recognizer is currently listening for audio input. */
  get listening() {
    return !!this.state.get("listening");
  }

  /** Returns the accumulated final transcript text from recognition results. */
  get transcript() {
    return this.state.get("transcript") || '';
  }
  
  async whenFinished() {
    if(!this.listening) {
      this.start()
    }

    return await this.waitFor("end").then(() => this.transcript)  
  }

  start() {
    this.state.set('transcript', '')

    if (!this.listening && this.recognition) {
      this.recognition.start();
      this.state.set("listening", true);
      this.emit("start");
    }
  }

  stop() {
    if (this.listening && this.recognition) {
      this.recognition.stop();
      this.state.set("listening", false);
      this.emit("stop");
    }
  }

  abort() {
    if (this.listening && this.recognition) {
      this.recognition.abort();
      this.state.set("listening", false);
      this.emit("abort");
    }
  }

  clearTranscript() {
    this.state.set("transcript", "");
  }
}

export default VoiceRecognition;