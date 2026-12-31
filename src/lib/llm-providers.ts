/**
 * Hosted model providers people can use with their own API key, beside Claude. Each speaks the
 * OpenAI chat API at `url`. The list is fixed, never typed in by users, so the server only
 * sends a person's key to the provider they picked it for.
 */
export interface LlmProvider {
  id: string;
  name: string;
  /** Base of its OpenAI-compatible API: …/chat/completions and …/models live under it. */
  url: string;
}

export const LLM_PROVIDERS: LlmProvider[] = [
  { id: "openai", name: "OpenAI", url: "https://api.openai.com/v1" },
  { id: "gemini", name: "Google Gemini", url: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { id: "deepseek", name: "DeepSeek", url: "https://api.deepseek.com/v1" },
  // Several Chinese providers run a separate service, with separate keys, outside mainland China.
  { id: "qwen", name: "Qwen (Alibaba Cloud, China)", url: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { id: "qwen-intl", name: "Qwen (Alibaba Cloud, international)", url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
  { id: "glm", name: "GLM (Zhipu, China)", url: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "glm-intl", name: "GLM (Z.ai, international)", url: "https://api.z.ai/api/paas/v4" },
  { id: "kimi", name: "Kimi (Moonshot, China)", url: "https://api.moonshot.cn/v1" },
  { id: "kimi-intl", name: "Kimi (Moonshot, international)", url: "https://api.moonshot.ai/v1" },
  { id: "doubao", name: "Doubao (Volcengine Ark)", url: "https://ark.cn-beijing.volces.com/api/v3" },
  { id: "minimax", name: "MiniMax (China)", url: "https://api.minimaxi.com/v1" },
  { id: "minimax-intl", name: "MiniMax (international)", url: "https://api.minimax.io/v1" },
];
