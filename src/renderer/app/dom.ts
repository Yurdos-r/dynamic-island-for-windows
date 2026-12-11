export function createElement<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  options: {
    className?: string;
    text?: string;
    attributes?: Record<string, string>;
    dataset?: Record<string, string>;
  } = {}
) {
  const element = document.createElement(tagName);

  if (options.className) {
    element.className = options.className;
  }

  if (options.text !== undefined) {
    element.textContent = options.text;
  }

  Object.entries(options.attributes ?? {}).forEach(([key, value]) => {
    element.setAttribute(key, value);
  });

  Object.entries(options.dataset ?? {}).forEach(([key, value]) => {
    element.dataset[key] = value;
  });

  return element;
}

// Write helpers for the sync code, which re-runs on every snapshot. They only
// touch the DOM when the value actually changes: an unchanged write still
// queues mutation records and style invalidation, and re-setting a width
// restarts its transition.
export function setData(element: HTMLElement, key: string, value: string) {
  if (element.dataset[key] !== value) {
    element.dataset[key] = value;
  }
}

export function setDataset(element: HTMLElement, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    setData(element, key, value);
  }
}

export function setAttr(element: Element, name: string, value: string) {
  if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

export function setTextContent(element: Node, value: string) {
  if (element.textContent !== value) {
    element.textContent = value;
  }
}

export function setHidden(element: HTMLElement, hidden: boolean) {
  if (element.hidden !== hidden) {
    element.hidden = hidden;
  }
}

type DiffStyleProperty = "width" | "backgroundImage";
const lastWrittenStyles = new WeakMap<HTMLElement, Partial<Record<DiffStyleProperty, string>>>();

// Compares against the last value written rather than reading element.style back,
// because the browser re-serializes values (url("…"), numbers) on read.
export function setStyle(element: HTMLElement, property: DiffStyleProperty, value: string) {
  const written = lastWrittenStyles.get(element) ?? {};
  if (written[property] === value) {
    return;
  }

  element.style[property] = value;
  written[property] = value;
  lastWrittenStyles.set(element, written);
}

export function createIcon(name: string, label: string) {
  const fragment = document.createDocumentFragment();
  const icon = createElement("i", {
    attributes: {
      "data-lucide": name,
      "aria-hidden": "true"
    }
  });
  const srOnly = createElement("span", {
    className: "sr-only",
    text: label
  });

  fragment.append(icon, srOnly);
  return fragment;
}
