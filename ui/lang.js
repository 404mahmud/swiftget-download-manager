// Import this first in every page: it loads the language before the page draws itself.
import { setLanguage, translateDom, language } from '../lib/i18n.js';

const { settings } = await chrome.storage.local.get('settings');
const pref = (settings && settings.language) || 'auto';
setLanguage(pref);
document.documentElement.lang = language();
translateDom(document.documentElement);

// The add and batch windows may hold something the user typed, so those stay as they are.
if (!/(dialog|batch|links)\.html$/.test(location.pathname)) {
  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type === 'settings' && (msg.settings.language || 'auto') !== pref) location.reload();
  });
}
