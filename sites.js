// Sites de IA suportados pela Ponte. Os seletores são o mínimo necessário:
// a extensão MCP Local (carregada dentro do navegador da ponte) faz o resto.
module.exports = {
  deepseek: {
    nome: 'DeepSeek',
    url: 'https://chat.deepseek.com/',
    novo: 'https://chat.deepseek.com/',
    composer: 'textarea',
    respostas: '.ds-markdown',
    login: /sign_in|login|signin/i,
  },
  qwen: {
    nome: 'Qwen',
    url: 'https://chat.qwen.ai/',
    novo: 'https://chat.qwen.ai/',
    composer: 'textarea, [contenteditable="true"]',
    respostas: '[class*="markdown"]',
    login: /auth|login|signin/i,
  },
  gemini: {
    nome: 'Gemini',
    url: 'https://gemini.google.com/app',
    novo: 'https://gemini.google.com/app',
    composer: '.ql-editor, [contenteditable="true"]',
    respostas: 'message-content .markdown, .model-response-text [class*="markdown"]',
    login: /accounts\.google\.com|signin/i,
  },
  aistudio: {
    nome: 'AI Studio',
    url: 'https://aistudio.google.com/prompts/new_chat',
    novo: 'https://aistudio.google.com/prompts/new_chat',
    composer: 'textarea',
    respostas: 'ms-chat-turn [class*="model"] ms-cmark-node, .model-prompt-container [class*="markdown"], [class*="markdown"]',
    login: /accounts\.google\.com|signin/i,
  },
  zai: {
    nome: 'Z.ai',
    url: 'https://chat.z.ai/',
    novo: 'https://chat.z.ai/',
    composer: 'textarea',
    respostas: '[class*="markdown"]',
    login: /auth|login|signin/i,
  },
  chatgpt: {
    nome: 'ChatGPT',
    url: 'https://chatgpt.com/',
    novo: 'https://chatgpt.com/',
    composer: '.ProseMirror[contenteditable="true"], #prompt-textarea',
    respostas: '[data-response-body], [data-message-author-role="assistant"]',
    login: /auth\.openai|\/auth\/|\/log-?in/i,
  },
};
