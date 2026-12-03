import { asList, asText, isRecord } from '../values.js';
import { button, make } from './dom.js';

type Line = Record<string, unknown>;

/** Gets what goes back to brain, and what the card shows in place of its buttons. */
export type Answer = (response: Line, said: string) => void;

/**
 * A question of brain, as a card in the conversation: what brain showed before it asked (the
 * command, the change, the plan), the question, and the buttons or the field to answer it.
 */
export class QuestionCard {
  readonly element: HTMLElement;
  private readonly answers: HTMLElement;

  constructor(
    private readonly doc: Document,
    request: Line,
    answer: Answer,
  ) {
    this.element = make(doc, 'div', 'question');
    // It can take the keyboard without any of its buttons having it; Tab leads on to them.
    this.element.tabIndex = -1;
    this.answers = make(doc, 'div', 'answers');
    const context = asText(request.context);
    if (context) this.element.append(make(doc, 'pre', 'context', context));
    if (request.subtype === 'brain_question') this.askText(asText(request.prompt), answer);
    else this.askChoice(request, answer);
    this.element.append(this.answers);
  }

  /** The question is over: the card shows what was said in place of its buttons. */
  close(said: string): void {
    this.element.classList.add('answered');
    this.answers.replaceChildren(make(this.doc, 'div', 'said', said));
  }

  /**
   * The keyboard goes to the field to write in, else to the card itself: from there Tab or a click
   * picks a choice, and an Enter or a space meant for the box answers nothing, not even the
   * choice brain suggests.
   */
  focus(): void {
    (this.answers.querySelector<HTMLElement>('input.answer') ?? this.element).focus();
  }

  /** A line of text to write, sent with Enter or the button, or skipped. */
  private askText(prompt: string, answer: Answer): void {
    this.element.append(make(this.doc, 'div', 'title', prompt || 'Your answer:'));
    const field = make(this.doc, 'input', 'answer');
    const send = () => answer({ answer: field.value }, field.value || '(no answer)');
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') send();
    });
    this.answers.append(field, button(this.doc, 'primary', 'Send', 'Send the answer', send), button(this.doc, '', 'Skip', 'Do not answer', () => answer({}, '(no answer)')));
  }

  /** Choices: one button each, or boxes to tick and a button to send them. */
  private askChoice(request: Line, answer: Answer): void {
    this.element.append(make(this.doc, 'div', 'title', asText(request.title)));
    const choices = asList(request.choices)
      .filter(isRecord)
      .map((choice) => ({ label: asText(choice.label), hint: asText(choice.hint) }));
    const labelled = (element: HTMLElement, choice: { label: string; hint: string }) => {
      element.append(make(this.doc, 'span', '', choice.label), make(this.doc, 'span', 'hint', choice.hint));
      return element;
    };
    if (request.multi === true) {
      const boxes = choices.map((choice) => {
        const box = make(this.doc, 'input');
        box.type = 'checkbox';
        const row = make(this.doc, 'label', 'choice');
        row.append(box);
        this.answers.append(labelled(row, choice));
        return { box, label: choice.label };
      });
      const confirm = () => {
        const ticked = boxes.flatMap(({ box, label }, index) => (box.checked ? [{ index, label }] : []));
        answer({ picked: ticked.map((item) => item.index) }, ticked.map((item) => item.label).join(', ') || '(nothing chosen)');
      };
      this.answers.append(button(this.doc, 'primary', 'Confirm', 'Send the choices ticked', confirm));
      return;
    }
    const initial = Number(request.initial ?? 0);
    choices.forEach((choice, index) => {
      const pick = () => answer({ picked: [index] }, choice.label);
      this.answers.append(labelled(button(this.doc, index === initial ? 'choice primary' : 'choice', '', choice.hint, pick), choice));
    });
  }
}
