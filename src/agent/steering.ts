import { experimental_createSteering as createSteering, type Experimental_Steering, type Experimental_SteeringOutcome, type UserModelMessage } from 'ai';
import { formatBytes, loadImage, type ImageSink } from '../images.js';
import type { ToolContext } from '../tools/index.js';
import { AgentError } from './errors.js';

/**
 * Messages into a turn while it runs: what the user sends in between, the images tools show and
 * the reports of sub-agents. The model gets them after its current step.
 */

/** The channel for messages into one generation of a model. */
export type Steering = Experimental_Steering;
/** What the channel reports for a message the model took. */
export type Delivered = Extract<Experimental_SteeringOutcome, { type: 'delivered' }>;

/** The channel into the running turn of the main assistant, and the messages the model took through it. */
export class TurnChannel {
  private steering?: Steering;
  /** Messages the model took in a step that has not ended yet. */
  private handedOver: Array<{ step: number; message: UserModelMessage }> = [];

  /** The channel of the running turn; undefined between turns. */
  get current(): Steering | undefined {
    return this.steering;
  }

  /** Opens the channel for an attempt at a turn; what the model took in an attempt before is forgotten. */
  open(): Steering {
    this.handedOver = [];
    this.steering = createSteering();
    return this.steering;
  }

  close(): void {
    this.steering = undefined;
  }

  /** Remembers a message the model took, so that it is kept even if its step never ends. */
  taken(outcome: Delivered): void {
    this.handedOver.push({ step: outcome.stepNumber, message: outcome.message });
  }

  /**
   * Gives a message to the running turn. Without one, or when the turn ends before the model
   * takes it, `otherwise` is called: the message then waits for a turn of its own.
   */
  deliverOrElse(message: UserModelMessage, otherwise: () => void): void {
    const steering = this.steering;
    if (!steering) return otherwise();
    void steering.steer(message).then((outcome) => {
      if (outcome.type === 'delivered') this.taken(outcome);
      else otherwise();
    });
  }

  /** A step ended: the messages taken in it are part of the messages of the step now. */
  stepEnded(step: number): void {
    this.handedOver = this.handedOver.filter((entry) => entry.step > step);
  }

  /** The messages the model took in a step that did not end. */
  unfinished(): UserModelMessage[] {
    return this.handedOver.map((entry) => entry.message);
  }
}

/**
 * The way images reach a model that is at work: as a message into its conversation, which it
 * gets after the tool call that produced the image. `channel` is that conversation; `taken` hears
 * of an image the model took (the main assistant keeps it in the saved conversation).
 */
export function imageSink(channel: () => Steering | undefined, taken?: (outcome: Delivered) => void): ImageSink {
  return (image, why = 'asked') => {
    const steering = channel();
    if (!steering) throw new AgentError('An image can only be shown while a turn is running.');
    const text = `This is the image ${image.path} that ${why === 'asked' ? 'you asked to see' : 'the tool returned'}.`;
    // Not awaited: the message is delivered after the tool call has returned.
    void steering.steer({ role: 'user', content: [{ type: 'text', text }, { type: 'file', data: image.data, mediaType: image.mediaType }] }).then((outcome) => {
      if (taken && outcome.type === 'delivered') taken(outcome);
    });
    return `The image ${image.path} (${formatBytes(image.bytes)}) is shown to you in the next message.`;
  };
}

/** The same for an image file, as the view_image tool needs it. */
export function imageFiles(sink: ImageSink): NonNullable<ToolContext['showImage']> {
  return async (file, shownAs) => sink(await loadImage(file, shownAs));
}
