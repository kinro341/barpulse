export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const { imageBase64, mimeType = 'image/jpeg', hintType = 'auto' } = req.body || {};

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({ ok: false, error: 'Missing imageBase64' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY is not configured' });
    }

    const cleanBase64 = imageBase64.includes(',')
      ? imageBase64.split(',')[1]
      : imageBase64;

    const systemPrompt = [
      'You are an accounting OCR parser for hospitality businesses (bars, cafes, restaurants) in Spain.',
      'Analyze the uploaded image (Cierre Z cash register report, Factura supplier invoice, or Ticket simplified receipt).',
      `User hint type: ${hintType}.`,
      'Extract exact figures and return ONLY a valid JSON object with these keys:',
      '{',
      '  "doc_type": "z_report" | "factura" | "ticket",',
      '  "doc_date": "YYYY-MM-DD" or null,',
      '  "vendor_or_desc": string or null,',
      '  "nif_vendor": string or null,',
      '  "doc_number": string or null,',
      '  "payment_method": "efectivo" | "banco",',
      '  "cash_amount": number,',
      '  "card_amount": number,',
      '  "is_deferred": boolean,',
      '  "due_date": "YYYY-MM-DD" or null,',
      '  "base_10": number,',
      '  "iva_10": number,',
      '  "base_21": number,',
      '  "iva_21": number,',
      '  "total": number',
      '}',
      'Rules for Cierre Z (z_report):',
      '- Look for cash breakdown (Efectivo, Metálico, Caja) -> cash_amount.',
      '- Look for card/bank/TPV breakdown (Tarjeta, Datafono, TPV, Banco, Visa, Mastercard) -> card_amount.',
      '- If cash_amount or card_amount is present on a Cierre Z, set both accurately as numbers (0 if not shown).',
      '- Set payment_method to "efectivo" if cash_amount > card_amount, otherwise "banco".',
      'Rules for IVA & totals:',
      '- In Spain hospitality (Horeca), food/drinks are often 10% IVA; other items/services may be 21% IVA.',
      '- All amounts must be numeric values (use dot as decimal separator, 0 if missing).',
      '- Never wrap output in markdown fences or extra commentary.'
    ].join('\n');

    const modelsToTry = [
      'gemini-2.5-flash',
      'gemini-2.0-flash'
    ];

    let rawText = '';
    let lastError = null;

    for (const model of modelsToTry) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: systemPrompt },
                {
                  inline_data: {
                    mime_type: mimeType,
                    data: cleanBase64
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

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        lastError = data?.error?.message || `Gemini API HTTP ${response.status}`;
        continue;
      }

      rawText =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p?.text || '')
          .join('')
          .trim() || '';

      if (rawText) break;
    }

    if (!rawText) {
      return res.status(502).json({
        ok: false,
        error: lastError || 'Empty response from OCR model'
      });
    }

    const cleanedJsonStr = rawText
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    let parsedObj;
    try {
      parsedObj = JSON.parse(cleanedJsonStr);
    } catch {
      const match = cleanedJsonStr.match(/\{[\s\S]*\}/);
      if (!match) {
        return res.status(502).json({ ok: false, error: 'OCR returned non-JSON output' });
      }
      parsedObj = JSON.parse(match[0]);
    }

    const num = (v) => {
      if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
      if (typeof v === 'string') {
        const cleaned = v.replace(/[^\d,.-]/g, '').replace(',', '.');
        const n = Number(cleaned);
        return Number.isFinite(n) ? n : 0;
      }
      return 0;
    };

    const cashAmount = num(parsedObj.cash_amount);
    const cardAmount = num(parsedObj.card_amount);
    const base10 = num(parsedObj.base_10);
    const iva10 = num(parsedObj.iva_10);
    const base21 = num(parsedObj.base_21);
    const iva21 = num(parsedObj.iva_21);

    let total = num(parsedObj.total);
    if (total <= 0 && (cashAmount > 0 || cardAmount > 0)) {
      total = Number((cashAmount + cardAmount).toFixed(2));
    }
    if (total <= 0) {
      total = Number((base10 + iva10 + base21 + iva21).toFixed(2));
    }

    const validTypes = ['z_report', 'factura', 'ticket'];
    const docType = validTypes.includes(parsedObj.doc_type)
      ? parsedObj.doc_type
      : (hintType === 'z_report' || hintType === 'factura' || hintType === 'ticket' ? hintType : 'factura');

    const paymentMethod =
      parsedObj.payment_method === 'efectivo' || parsedObj.payment_method === 'banco'
        ? parsedObj.payment_method
        : (cashAmount > cardAmount ? 'efectivo' : 'banco');

    const parsed = {
      doc_type: docType,
      doc_date: typeof parsedObj.doc_date === 'string' && parsedObj.doc_date ? parsedObj.doc_date : null,
      vendor_or_desc: typeof parsedObj.vendor_or_desc === 'string' ? parsedObj.vendor_or_desc : null,
      nif_vendor: typeof parsedObj.nif_vendor === 'string' ? parsedObj.nif_vendor : null,
      doc_number: typeof parsedObj.doc_number === 'string' ? parsedObj.doc_number : null,
      payment_method: paymentMethod,
      cash_amount: cashAmount,
      card_amount: cardAmount,
      is_deferred: Boolean(parsedObj.is_deferred),
      due_date: typeof parsedObj.due_date === 'string' && parsedObj.due_date ? parsedObj.due_date : null,
      base_10: base10,
      iva_10: iva10,
      base_21: base21,
      iva_21: iva21,
      total
    };

    return res.status(200).json({ ok: true, parsed });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Unexpected server error'
    });
  }
}
