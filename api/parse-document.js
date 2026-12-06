export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { imageBase64, mimeType = 'image/jpeg', hintType = 'auto' } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ error: 'No image provided' });
    }

    const base64Clean = imageBase64.replace(/^data:image\/\w+;base64,/, '');

    const prompt = `
Ты бухгалтерский OCR-парсер для баров и ресторанов в Испании.
Распознай фото документа (подсказка типа: ${hintType}) и верни ТОЛЬКО валидный JSON.
Правила для Испании:
- doc_type: "z_report" (Cierre Z / отчёт дня), "factura" (полная фактура с NIF/IVA) или "ticket" (упрощённый чек).
- Раздели ставки IVA 10% (еда/напитки Horeca) и 21% (алкоголь/прочее), если видно на фото.
- Если не видно — ставь 0 или null.
Формат JSON:
{
  "doc_type": "z_report" | "factura" | "ticket",
  "doc_date": "YYYY-MM-DD",
  "due_date": "YYYY-MM-DD" | null,
  "is_deferred": boolean,
  "vendor_or_desc": "string",
  "nif_vendor": "string" | null,
  "doc_number": "string" | null,
  "payment_method": "efectivo" | "banco",
  "base_10": number,
  "iva_10": number,
  "base_21": number,
  "iva_21": number,
  "total": number
}
`;

    const apiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: base64Clean } }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json'
          }
        })
      }
    );

    if (!apiRes.ok) {
      const errText = await apiRes.text();
      return res.status(502).json({ error: 'Gemini API error', details: errText });
    }

    const data = await apiRes.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(text);

    return res.status(200).json({ ok: true, parsed });
  } catch (e) {
    return res.status(500).json({ error: 'Parse error', details: String(e) });
  }
}