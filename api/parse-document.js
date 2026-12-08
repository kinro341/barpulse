const DEFAULT_PRIMARY_MODEL = 'gemini-2.5-flash';
const DEFAULT_FALLBACK_MODELS = ['gemini-2.5-flash-lite', 'gemini-3-flash-preview'];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getModelCandidates() {
  const envPrimary = (process.env.GEMINI_MODEL || '').trim();
  const envFallbacks = (process.env.GEMINI_FALLBACK_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const list = [
    envPrimary || DEFAULT_PRIMARY_MODEL,
    ...envFallbacks,
    ...DEFAULT_FALLBACK_MODELS
  ];

  return Array.from(new Set(list.filter(Boolean)));
}

function isRetryableStatusOrMessage(status, message) {
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(message || '').toLowerCase();
  return (
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('unavailable') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('temporarily')
  );
}

function extractJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('Модель вернула не-JSON ответ');
  }
  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

async function callGeminiModel({ apiKey, modelName, base64Data, mimeType, hintType }) {
  const prompt = [
    'Ты бухгалтерский OCR-парсер для бара в Испании.',
    'Распознай документ на фото и верни ТОЛЬКО валидный JSON без пояснений и markdown.',
    `Подсказка по типу от пользователя: ${hintType || 'auto'}.`,
    'Схема JSON:',
    '{',
    '  "doc_type": "z_report" | "factura" | "ticket",',
    '  "doc_date": "YYYY-MM-DD" | null,',
    '  "vendor_or_desc": string | null,',
    '  "nif_vendor": string | null,',
    '  "doc_number": string | null,',
    '  "payment_method": "efectivo" | "banco",',
    '  "cash_amount": number,',
    '  "card_amount": number,',
    '  "is_deferred": boolean,',
    '  "due_date": "YYYY-MM-DD" | null,',
    '  "total": number,',
    '  "base_10": number,',
    '  "iva_10": number,',
    '  "base_21": number,',
    '  "iva_21": number',
    '}',
    'Если это Informe Z / Cierre Z, укажи doc_type="z_report", а наличные/карту в cash_amount и card_amount, если они видны.'
  ].join('\n');

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: mimeType || 'image/jpeg',
                data: base64Data
              }
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    })
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg =
      (payload && payload.error && payload.error.message) ||
      `HTTP ${response.status}`;
    const err = new Error(errMsg);
    err.status = response.status;
    err.retryable = isRetryableStatusOrMessage(response.status, errMsg);
    throw err;
  }

  const candidateText =
    payload &&
    payload.candidates &&
    payload.candidates[0] &&
    payload.candidates[0].content &&
    payload.candidates[0].content.parts
      ? payload.candidates[0].content.parts.map((p) => p.text || '').join('')
      : '';

  return extractJsonObject(candidateText);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY не задан на сервере' });
  }

  const { imageBase64, mimeType, hintType } = req.body || {};
  if (!imageBase64 || typeof imageBase64 !== 'string') {
    return res.status(400).json({ ok: false, error: 'Не передано изображение (imageBase64)' });
  }

  const base64Data = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
  const models = getModelCandidates();
  let lastError = null;

  for (const modelName of models) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const parsed = await callGeminiModel({
          apiKey,
          modelName,
          base64Data,
          mimeType,
          hintType
        });
        return res.status(200).json({
          ok: true,
          model: modelName,
          parsed
        });
      } catch (err) {
        lastError = err;
        const canRetrySameModel = err.retryable && attempt < 2;
        if (canRetrySameModel) {
          await sleep(700 * attempt);
          continue;
        }
        break;
      }
    }
  }

  return res.status(503).json({
    ok: false,
    model: models[0] || DEFAULT_PRIMARY_MODEL,
    triedModels: models,
    error: (lastError && lastError.message) || 'Все модели временно перегружены'
  });
}
