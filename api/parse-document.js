import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY
});

const MODEL_NAME = 'gemini-3.8-flash';

const SYSTEM_PROMPT = `
Ты — бухгалтерский OCR-парсер для бизнеса в Испании (бар / ресторан / кафе, режимы Autónomo и SL).
По изображению документа (Cierre Z / Informe Z, Factura от поставщика или Ticket / factura simplificada) извлеки данные и верни ТОЛЬКО валидный JSON без markdown-разметки.

Правила полей:
- doc_type: "z_report" (если это Informe Z / Cierre Z / закрытие кассы/смены), "factura" (если это полный счёт-фактура с реквизитами/NIF и выделенным IVA), или "ticket" (если это упрощённый чек / ticket). Если передан hintType и он явно подходит, учитывай его, но при явном Informe Z ставь "z_report".
- doc_date: строка формата "YYYY-MM-DD" (если на Informe Z есть "Hasta" / дата закрытия — бери её, иначе дату документа). Если дата не распознана — null.
- vendor_or_desc: строка — название заведения (для Cierre Z, например "Cierre Z") или поставщика / описание расхода.
- nif_vendor: строка — NIF / CIF поставщика (например "B03112233") или пустая строка "".
- doc_number: строка — номер документа / Z-отчёта / фактуры или пустая строка "".
- payment_method: "efectivo" или "banco".
- cash_amount: число >= 0 — сумма наличными / Efectivo (особенно для Cierre Z, если указана строка Efectivo).
- card_amount: число >= 0 — сумма картой / Tarjeta / TPV / Banco (особенно для Cierre Z, если указана строка Tarjeta).
- is_deferred: булево true/false — оплата с отсрочкой (pago aplazado / vencimiento), обычно false.
- due_date: строка "YYYY-MM-DD" или null.
- total: число >= 0 — итоговая сумма документа с IVA.
- base_10: число >= 0 — налоговая база по ставке 10% (Horeca / еда / напитки).
- iva_10: число >= 0 — сумма IVA 10%.
- base_21: число >= 0 — налоговая база по ставке 21%.
- iva_21: число >= 0 — сумма IVA 21%.

Если на документе указана только общая сумма налога (например "Impuestos Totales" на Informe Z) и нет разбивки 10%/21%, распредели её в iva_10 (если это общепит/Horeca) или уточни базы так, чтобы base + iva соответствовало логике документа. Все денежные поля возвращай числами (не строками), с точностью до двух знаков после запятой.
`.trim();

function normalizeNumber(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Number(val.toFixed(2));
  }
  if (typeof val === 'string') {
    const cleaned = val
      .replace(/[€\s]/g, '')
      .replace(/\.(?=\d{3}(?:,|$))/g, '')
      .replace(',', '.');
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) {
      return Number(parsed.toFixed(2));
    }
  }
  return fallback;
}

function normalizeDate(val) {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const dmyMatch = trimmed.match(/^(\d{2})[./-](\d{2})[./-](\d{4})$/);
  if (dmyMatch) {
    return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
  }
  return null;
}

function normalizeParsedDoc(raw, hintType = 'factura') {
  const obj = raw && typeof raw === 'object' ? raw : {};

  let docType = obj.doc_type;
  if (!['z_report', 'factura', 'ticket'].includes(docType)) {
    docType = ['z_report', 'factura', 'ticket'].includes(hintType) ? hintType : 'factura';
  }

  const cashAmount = normalizeNumber(obj.cash_amount, 0);
  const cardAmount = normalizeNumber(obj.card_amount, 0);
  let total = normalizeNumber(obj.total, 0);
  if (total <= 0 && (cashAmount > 0 || cardAmount > 0)) {
    total = Number((cashAmount + cardAmount).toFixed(2));
  }

  const base10 = normalizeNumber(obj.base_10, 0);
  const iva10 = normalizeNumber(obj.iva_10, 0);
  const base21 = normalizeNumber(obj.base_21, 0);
  const iva21 = normalizeNumber(obj.iva_21, 0);

  let paymentMethod = obj.payment_method === 'efectivo' ? 'efectivo' : 'banco';
  if (docType === 'z_report' && cashAmount > 0 && cardAmount === 0) {
    paymentMethod = 'efectivo';
  }

  const isDeferred = docType === 'z_report' ? false : Boolean(obj.is_deferred);
  const dueDate = isDeferred ? normalizeDate(obj.due_date) : null;

  return {
    doc_type: docType,
    doc_date: normalizeDate(obj.doc_date),
    vendor_or_desc:
      typeof obj.vendor_or_desc === 'string' && obj.vendor_or_desc.trim()
        ? obj.vendor_or_desc.trim()
        : (docType === 'z_report' ? 'Cierre Z' : ''),
    nif_vendor: typeof obj.nif_vendor === 'string' ? obj.nif_vendor.trim() : '',
    doc_number: typeof obj.doc_number === 'string' ? obj.doc_number.trim() : '',
    payment_method: paymentMethod,
    cash_amount: cashAmount,
    card_amount: cardAmount,
    is_deferred: isDeferred,
    due_date: dueDate,
    total,
    base_10: base10,
    iva_10: iva10,
    base_21: base21,
    iva_21: iva21
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  if (!process.env.GEMINI_API_KEY) {
    return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY is not configured on server' });
  }

  try {
    const {
      imageBase64,
      mimeType = 'image/jpeg',
      hintType = 'factura'
    } = req.body || {};

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ ok: false, error: 'imageBase64 is required' });
    }

    const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
    const safeMime = typeof mimeType === 'string' && mimeType.startsWith('image/')
      ? mimeType
      : 'image/jpeg';

    const response = await ai.models.generateContent({
      model: MODEL_NAME,
      contents: [
        {
          inlineData: {
            data: cleanBase64,
            mimeType: safeMime
          }
        },
        {
          text: `${SYSTEM_PROMPT}\n\nПодсказка пользователя по типу документа (hintType): ${hintType}`
        }
      ],
      config: {
        responseMimeType: 'application/json',
        temperature: 0.1
      }
    });

    const rawText = response?.text || '{}';
    let parsedJson = {};
    try {
      parsedJson = JSON.parse(rawText);
    } catch (_) {
      const match = rawText.match(/\{[\s\S]*\}/);
      parsedJson = match ? JSON.parse(match[0]) : {};
    }

    const parsed = normalizeParsedDoc(parsedJson, hintType);
    return res.status(200).json({
      ok: true,
      model: MODEL_NAME,
      parsed
    });
  } catch (err) {
    console.error('parse-document error:', err);
    return res.status(500).json({
      ok: false,
      error: err?.message || 'OCR recognition failed'
    });
  }
}
