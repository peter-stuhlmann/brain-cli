/** Building blocks of the page of the chat window. */

/** A new element of `doc`, with its class and its text. */
export function make<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className = '', content?: string): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

/** A button; `html` is markup of the page, never text from outside. */
export function button(doc: Document, className: string, html: string, title: string, action: () => void): HTMLButtonElement {
  const element = make(doc, 'button', className);
  element.innerHTML = html;
  element.title = title;
  element.addEventListener('click', action);
  return element;
}
