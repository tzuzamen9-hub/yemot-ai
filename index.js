const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const port = process.env.PORT || 3000;
const PUBLIC_URL = process.env.PUBLIC_URL;
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const YEMOT_USER = (process.env.YEMOT_USER || '').trim();
const YEMOT_PASS = (process.env.YEMOT_PASS || '').trim();
const API_SECRET = (process.env.API_SECRET || '').trim();

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
const GEMINI_VOICE = 'Charon'; // קולות נוספים: 'Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr', 'Aoede'

const audioDir = path.join(__dirname, 'public', 'audio');
fs.mkdirSync(audioDir, { recursive: true });
app.use('/audio', express.static(audioDir));

const conversations = new Map();
const callFiles = new Map();

// פונקציה למחיקת קובץ מימות המשיח
async function deleteFromYemot(deletePath) {
  if (!YEMOT_USER || !YEMOT_PASS || !deletePath) return;

  try {
    const token = `${YEMOT_USER}:${YEMOT_PASS}`;

    // ivr/3/xxx.wav → ivr2:3/xxx.wav
    let what = String(deletePath).trim();

    if (what.startsWith('ivr2:')) {
      // כבר תקין
    } else if (what.startsWith('ivr/')) {
      what = 'ivr2:' + what.slice(4);
    } else {
      what = `ivr2:3/${what}`;
    }

    const url = `https://www.call2all.co.il/ym/api/FileAction?token=${encodeURIComponent(token)}&action=delete&what=${encodeURIComponent(what)}`;

    const res = await fetch(url);
    const data = await res.json();

    console.log('Yemot delete:', what, '→', JSON.stringify(data));
  } catch (err) {
    console.error('Error deleting from Yemot:', deletePath, err.message);
  }
}

const SYSTEM_PROMPT = `אתה עוזר קולי טלפוני חכם, אמין ומדויק בעברית.
ענה תמיד בעברית ברורה, קצרה ותמציתית (1 עד 3 משפטים), המתאימה להקראה בטלפון, ללא כוכביות, ראשי תיבות, סוגריים או רשימות.
ההודעות של המשתמש מגיעות מתמלול אוטומטי של שיחת טלפון, ועלולות להכיל מילים שגויות. נסה להבין את הכוונה לפי צליל המילים ולפי מה שנאמר קודם בשיחה.
אם לא הבנת, שאל שאלה קצרה וממוקדת, למשל "התכוונת לשאול על...?". אל תמציא תשובה לשאלה שלא הבנת. אל תמציא שמות עסקים או כתובות. כששואלים על מקום בסביבה ולא ברור איפה בדיוק, שאל קודם באיזו עיר ובאיזה רחוב. לעולם אל תכתוב ראשי תיבות, אלא תמיד את המילים המלאות, למשל חבר כנסת ולא ח"כ, ארצות הברית ולא ארה"ב.`;
const ABBREVIATIONS = {
  'ח"כ': 'חבר כנסת',
  'ח"כים': 'חברי כנסת',
  'ארה"ב': 'ארצות הברית',
  'רה"מ': 'ראש הממשלה',
  'רוה"מ': 'ראש הממשלה',
  'יו"ר': 'יושב ראש',
  'ד"ר': 'דוקטור',
  'עו"ד': 'עורך דין',
  'ביה"ס': 'בית הספר',
  'בי"ח': 'בית חולים',
  'איו"ש': 'יהודה ושומרון',
  'חו"ל': 'חוץ לארץ',
  'ת"א': 'תל אביב',
  'ק"מ': 'קילומטר',
  'ש"ח': 'שקלים',
  'ע"י': 'על ידי',
  'אח"כ': 'אחר כך',
  'צה"ל': 'צהל'
};

function expandAbbreviations(text) {
  let result = text.replace(/[״“”]/g, '"'); // אחידות בסוגי הגרשיים
  for (const [short, full] of Object.entries(ABBREVIATIONS)) {
    // מזהה גם עם אותיות בהתחלה, כמו "בארה"ב"
    const pattern = new RegExp(`(?<![א-ת])([והבלמשכ]{0,3})${short}(?![א-ת])`, 'g');
    result = result.replace(pattern, `$1${full}`);
  }
  return result;
}

function sanitizeForYemot(text) {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/["'=&.*#:;-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function transcribeWithGroq(audioBuffer) {
  const groqAudioUrl = 'https://api.groq.com/openai/v1/audio/transcriptions';

  const formData = new FormData();
  const blob = new Blob([audioBuffer], { type: 'audio/wav' });
  formData.append('file', blob, 'audio.wav');
  formData.append('model', 'whisper-large-v3');
  formData.append('language', 'he');
  formData.append('prompt', 'שיחת טלפון בעברית. שאלות ובקשות של משתמש.');

  const response = await fetch(groqAudioUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${GROQ_API_KEY}`
    },
    body: formData
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq Whisper error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return (data.text || '').trim();
}

// תוכנת הבינה מלאכותית
async function askGroqChat(history) {
  const groqChatUrl = 'https://api.groq.com/openai/v1/chat/completions';
  const now = new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });

  const response = await fetch(groqChatUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
           messages: [
        {
          role: 'system',
          content: `${SYSTEM_PROMPT}
התאריך והשעה עכשיו בישראל: ${now}.
יש לך כלי חיפוש באינטרנט. השתמש בו בכל שאלה על חדשות, מזג אוויר, מחירים, זמנים, תוצאות ספורט, בעלי תפקידים או כל מידע שעשוי להשתנות, וגם כשאינך בטוח. אל תגיד שאין לך גישה לאינטרנט.
אל תקריא קישורים או מקורות.`
        },
        ...history
      ],
      tools: [
        { type: 'browser_search' }
      ],
      reasoning_effort: 'low',
      temperature: 0.3,
      max_tokens: 2048
    })
  });

  if (!response.ok) {
    const errText = await response.text();
      console.log('Search used:', Boolean(data.choices?.[0]?.message?.executed_tools?.length)); // חדש
  return expandAbbreviations((data.choices?.[0]?.message?.content || '').replace(/【[^】]*】/g, '').trim());
    throw new Error(`Groq Chat error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}

// העלאת התשובה לימות המשיח
async function uploadToYemot(localFilePath, remoteFileName) {
  if (!YEMOT_USER || !YEMOT_PASS) {
    throw new Error('YEMOT_USER or YEMOT_PASS missing');
  }

  const token = `${YEMOT_USER}:${YEMOT_PASS}`;
  const yemotPath = `ivr2:3/${remoteFileName}`;

  const form = new FormData();
  const fileBuffer = fs.readFileSync(localFilePath);
  const blob = new Blob([fileBuffer], { type: 'audio/wav' });
  form.append('token', token);
  form.append('path', yemotPath);
  form.append('convertAudio', '1');
  form.append('file', blob, remoteFileName);

  const uploadUrl = 'https://www.call2all.co.il/ym/api/UploadFile';
  const res = await fetch(uploadUrl, {
    method: 'POST',
    body: form
  });

  const data = await res.json();
  console.log('Yemot upload response:', JSON.stringify(data));

  if (data.responseStatus !== 'OK' && !data.success) {
    throw new Error('Yemot upload failed: ' + JSON.stringify(data));
  }

  const playPath = remoteFileName.replace(/\.(mp3|wav)$/i, '');
  const deletePath = data.path || `ivr/3/${playPath}`;

  console.log('Yemot play path:', playPath);
  console.log('Yemot delete path:', deletePath);

  return { playPath, deletePath };
}

// פונקציית עזר שהופכת PCM גולמי של Gemini לקובץ WAV תקני
function pcmToWav(pcmBuffer, sampleRate = 24000, numChannels = 1, bitDepth = 16) {
  const byteRate = sampleRate * numChannels * (bitDepth / 8);
  const blockAlign = numChannels * (bitDepth / 8);
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

// שליחת התשובה לדיבור עם Gemini
async function textToSpeechFile(text, fileName, callId) {
  const maxRetries = 3;
  let lastError = null;
  const wavFileName = fileName.replace(/\.(mp3|wav)$/i, '.wav');

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const finalPath = path.join(audioDir, wavFileName);

    try {
      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts', // חדש
        contents: [{ parts: [{ text }] }],   // חדש: רק הטקסט, בלי הוראות
        config: {
          httpOptions: { timeout: 20000 },
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: GEMINI_VOICE },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        throw new Error('No audio data returned from Gemini');
      }

      const pcmBuffer = Buffer.from(base64Audio, 'base64');
      const wavBuffer = pcmToWav(pcmBuffer, 24000, 1, 16);

      fs.writeFileSync(finalPath, wavBuffer);
      console.log(`TTS created (attempt ${attempt}):`, finalPath);

      if (!fs.existsSync(finalPath) || fs.statSync(finalPath).size < 1000) {
        throw new Error('Audio file missing or too small');
      }

      const { playPath, deletePath } = await uploadToYemot(finalPath, wavFileName);
      console.log('Uploaded to Yemot path:', playPath);

      try { fs.unlinkSync(finalPath); } catch (_) {}

      if (callId) {
        if (!callFiles.has(callId)) {
          callFiles.set(callId, []);
        }
        callFiles.get(callId).push(deletePath);
        console.log('File saved for call:', callId, '→', deletePath);
      }

      return playPath;
    } catch (err) {
      lastError = err;
      console.error(`TTS attempt ${attempt} failed:`, err.message);
      try { if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath); } catch (_) {}
      if (err.status === 429) break; // המכסה נגמרה, אין טעם לנסות שוב

      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 500 * attempt));
      }
    }
  }

  throw lastError || new Error('TTS failed after retries');
}

app.all('/yemot', upload.any(), async (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');

  const params = { ...req.query, ...req.body };
    if (!API_SECRET || params.secret !== API_SECRET) {
    console.log('Unauthorized request to /yemot');
    return res.status(403).send('');
  }
  const callId = params.ApiCallId || 'default_call';

  if (params.hangup === 'yes' || params.Hangup === 'yes') {
    console.log('=== Call ended ===', callId);

    const files = callFiles.get(callId) || [];
    console.log('Files to delete:', files);

    for (const fileName of files) {
      await deleteFromYemot(fileName);
    }

    callFiles.delete(callId);
    conversations.delete(callId);

    return res.send('');
  }

  let audioBuffer = null;

  if (req.files && req.files.length > 0) {
    audioBuffer = req.files[0].buffer;
  } else if (params.user_audio || params.what) {
    const rawAudio = params.user_audio || params.what;
    const filePath = Array.isArray(rawAudio) ? rawAudio[rawAudio.length - 1] : rawAudio;

    if (filePath && YEMOT_USER && YEMOT_PASS) {
      try {
        const yemotPath = filePath.startsWith('ivr2:') ? filePath : `ivr2:${filePath}`;
        const token = `${YEMOT_USER}:${YEMOT_PASS}`;
        const yemotBase = 'https://www.call2all.co.il/ym/api/DownloadFile';
        const downloadUrl = `${yemotBase}?token=${encodeURIComponent(token)}&path=${encodeURIComponent(yemotPath)}`;

        const fileRes = await fetch(downloadUrl);
        const contentType = fileRes.headers.get('content-type') || '';

        if (fileRes.ok && !contentType.includes('application/json') && !contentType.includes('text/html')) {
          audioBuffer = Buffer.from(await fileRes.arrayBuffer()); // רק פעם אחת
          deleteFromYemot(yemotPath); // מוחק את ההקלטה של המתקשר
        }
      } catch (err) {
        console.error('Error downloading file from Yemot:', err);
      }
    }
  }

  // שלב 1: תחילת שיחה
  if (!audioBuffer) {
    conversations.set(callId, []);

    if (PUBLIC_URL) {
      try {
        const welcomePath = await textToSpeechFile(
          'שלום, במה אוכל לעזור? דברו לאחר הצליל, ולסיום סולמית,.',
          `welcome_${callId}.wav`,
          callId
        );
        return res.send(`read=f-${welcomePath}=user_audio,no,record`);
      } catch (e) {
        console.error('TTS Fallback:', e);
      }
    }
    return res.send('read=t-שלום ההקראה של גימיני קרסה במה אוכל לעזור דברו לאחר הצליל ולסיום סולמית =user_audio,no,record');
  }

  // שלב 2: תמלול ומענה עם Groq
  try {
    const userText = await transcribeWithGroq(audioBuffer);
    console.log('User said (Groq Whisper):', userText);

    if (!userText || userText.length < 2) {
      return res.send('read=t-סליחה לא שמעתי ברור אנא חזרו על השאלה לאחר הצליל=user_audio,no,record');
    }

    const history = conversations.get(callId) || [];
    history.push({ role: 'user', content: userText });

    const aiReply = await askGroqChat(history) || 'סליחה, לא הצלחתי לענות על כך.';
    console.log('AI Reply (Groq):', aiReply);

    history.push({ role: 'assistant', content: aiReply });
    conversations.set(callId, history);

    if (PUBLIC_URL) {
      try {
        const fileName = `reply_${callId}_${Date.now()}.wav`;
        const audioPath = await textToSpeechFile(aiReply, fileName, callId);
        return res.send(`read=f-${audioPath}=user_audio,no,record`);
      } catch (e) {
        console.error('TTS Fallback:', e);
      }
    }

    const cleanReply = sanitizeForYemot(aiReply);
    return res.send(`read=t-${cleanReply}=user_audio,no,record`);

  } catch (error) {
    console.error('Groq Error:', error);
    return res.send('id_list_message=t-אירעה שגיאה זמנית.&go_to_folder=hangup');
  }
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
