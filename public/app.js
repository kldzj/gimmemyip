/**
 * Check required controls against the server-rendered page before using them.
 * @template {Element} T
 * @param {string} selector
 * @param {new () => T} type
 */
function required(selector, type) {
  const element = document.querySelector(selector);
  if (!(element instanceof type)) throw new Error(`Expected ${type.name} at ${selector}`);
  return element;
}

/** @param {string} selector */
const $ = selector => required(selector, HTMLElement);
const choices = $('nav').querySelectorAll('a');
const initial = required('nav a[aria-current="true"]', HTMLAnchorElement);
const addressDisplay = $('#address');
const copyIP = required('#copy-ip', HTMLButtonElement);
const copyCommand = required('#copy-command', HTMLButtonElement);
const output = required('#endpoint', HTMLSelectElement);
const plain = required('#plain', HTMLAnchorElement);
let current = initial;
let address = addressDisplay.textContent;
let hidden = false;
/** @type {AbortController | undefined} */
let pending;

const scheme = matchMedia('(prefers-color-scheme: dark)');
/** @param {boolean} dark */
function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('#theme').ariaLabel = dark ? 'Switch to light mode' : 'Switch to dark mode';
}
setTheme(scheme.matches);
scheme.onchange = event => setTheme(event.matches);
$('#theme').onclick = () => setTheme(document.documentElement.dataset.theme !== 'dark');

function displayAddress() {
  const length = address.length;
  addressDisplay.dataset.length = length > 20 ? 'long' : length > 15 ? 'medium' : length > 12 ? 'wide' : 'short';
  addressDisplay.textContent = hidden ? '••••••••••' : address;
  if (!hidden && length > 20) {
    // Break near the middle of long IPv6 addresses without inserting spaces on copy.
    const middle = length / 2;
    const breaks = [...address.matchAll(/:(?!:)/g)].map(match => match.index + 1);
    const split = breaks.reduce((a, b) => Math.abs(a - middle) < Math.abs(b - middle) ? a : b);
    addressDisplay.replaceChildren(address.slice(0, split), document.createElement('wbr'), address.slice(split));
  }
}

$('#privacy').onclick = () => {
  hidden = !hidden;
  $('#privacy span').textContent = hidden ? 'Show IP' : 'Hide IP';
  $('#privacy').classList.toggle('masked', hidden);
  displayAddress();
};

/** @param {string} value */
function ipVersion(value) {
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) && value.split('.').every(n => Number(n) <= 255)) {
    return 'IPv4';
  }
  if (/^[\da-f:.]{2,45}$/i.test(value) && URL.canParse(`http://[${value}]/`)) return 'IPv6';
}

function updateCommand() {
  const tool = required('input[name="client"]:checked', HTMLInputElement).value;
  $('#program').textContent = tool;
  $('#url').textContent = current.origin + output.value;
  copyCommand.querySelector('use')?.setAttribute('href', '#copy');
}
$('.command-options').onchange = updateCommand;
window.addEventListener('pageshow', updateCommand);

/**
 * Explain a rate-limited lookup. Retry-After is read only as whole seconds, 1 or more.
 * @param {string | null} retryAfter
 */
function tooManyLookups(retryAfter) {
  // Keep the digits as text, so a value of any length is shown exactly as sent.
  const seconds = retryAfter !== null && /^\d+$/.test(retryAfter) ? retryAfter.replace(/^0+/, '') : '';
  const wait = seconds ? `in ${seconds} ${seconds === '1' ? 'second' : 'seconds'}` : 'in a minute';
  return `Too many lookups. Try again ${wait}. Still showing the last result.`;
}

/** @param {HTMLAnchorElement} choice */
async function lookup(choice) {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  const timer = setTimeout(() => controller.abort(), 5000);
  const label = choice.textContent;
  const endpoint = choice === initial ? '/ip' : new URL('/ip', choice.href).href;
  $('#lookup').textContent = label === 'Auto' ? 'Checking your IP…' : `Checking ${label}…`;
  $('#refresh').setAttribute('aria-busy', 'true');
  copyIP.disabled = true;
  const failed = label === 'Auto' ? 'Couldn’t refresh your IP.' : `Couldn’t connect over ${label}.`;
  let failure = `${failed} Still showing the last result. Check your connection and try again.`;
  try {
    const response = await fetch(endpoint, {
      signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
    });
    if (response.status === 429) failure = tooManyLookups(response.headers.get('Retry-After'));
    if (!response.ok) throw new Error();
    const value = (await response.text()).trim();
    const version = ipVersion(value);
    if (!version || (label !== 'Auto' && label !== version)) throw new Error();
    if (pending !== controller) return;

    current.ariaCurrent = 'false';
    current = choice;
    current.ariaCurrent = 'true';
    address = value;
    displayAddress();
    $('#family').textContent = version;
    plain.href = endpoint;
    for (const link of $('details').querySelectorAll('a')) {
      link.href = choice === initial ? link.pathname : new URL(link.pathname, choice.href).href;
    }
    copyIP.querySelector('use')?.setAttribute('href', '#copy');
    updateCommand();
    $('#lookup').textContent = '';
    notify(`${version} address updated`);
  } catch {
    if (pending !== controller) return;
    $('#lookup').textContent = failure;
  } finally {
    clearTimeout(timer);
    if (pending === controller) {
      pending = undefined;
      copyIP.disabled = false;
      $('#refresh').removeAttribute('aria-busy');
    }
  }
}

// On a local preview the public links are ordinary links. Never query another host on page load.
for (const choice of choices) {
  choice.onclick = event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    if (choice !== initial && initial.origin !== location.origin) return;
    event.preventDefault();
    lookup(choice);
  };
}
$('#refresh').onclick = () => lookup(current);

let clearMessage = 0;
/** @param {string} message */
function notify(message, duration = 1800) {
  clearTimeout(clearMessage);
  $('#feedback').textContent = message;
  clearMessage = setTimeout(() => { $('#feedback').textContent = ''; }, duration);
}

/**
 * @param {HTMLButtonElement} button
 * @param {HTMLElement} target Text to select if the clipboard is unavailable.
 * @param {() => string} value Read the current value even when the IP is masked.
 * @param {string} message
 */
function enableCopy(button, target, value, message) {
  let reset = 0;
  const icon = button.querySelector('use');
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(value());
      notify(message);
      icon?.setAttribute('href', '#tick');
      clearTimeout(reset);
      reset = setTimeout(() => icon?.setAttribute('href', '#copy'), 1800);
    } catch {
      if (target === addressDisplay && hidden) {
        notify('Show your IP to copy it manually.', 4500);
        return;
      }
      const selection = window.getSelection();
      if (!selection) return notify('Select the text and copy it manually.', 4500);
      selection.selectAllChildren(target);
      notify('Text selected. Use your device’s Copy command.', 4500);
    }
  };
}
enableCopy(copyIP, addressDisplay, () => address, 'IP copied');
enableCopy(copyCommand, $('code'), () => $('code').textContent, 'Command copied');

displayAddress();
document.querySelectorAll('[data-js]').forEach(element => element.removeAttribute('hidden'));
