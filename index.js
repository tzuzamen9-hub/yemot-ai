const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const port = process.env.PORT || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://yemot-ai-seu0.onrender.com').trim().replace(/\/$/, '');
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const GROQ_CHAT_MODEL = (process.env.GROQ_CHAT_MODEL || 'llama-3.3-70b-versatile').trim();
const YEMOT_USER = (process.env.YEMOT_USER || '').trim();
const YEMOT_PASS = (process.env.YEMOT_PASS || '').trim();

const audioDir = path.join(__dirname, 'public', 'audio');
fs.mkdirSync(audioDir, { recursive: true });
app.use('/audio', express.static(audioDir));

const conversations = new Map();

const SYSTEM_PROMPT = `אתה עוזר קולי טלפוני חכם, אמין ומדויק בעברית.
ענה תמיד בעברית ברורה, קצרה ותמציתית (1 עד 3 משפטים קצרים), המתאימה להקראה בטלפון, ללא כוכביות, סוגריים או רשימות.
אם השאלה לא ברורה, בקש בנימוס לחזור עליה.`;

function splitTextForTTS(text, maxLen = 180) {
  const clean = text.replace(/[*#_`~()[\]]/g, '').replace(/\s+/g, ' ').trim();
  const words = clean.split(' ');
  const chunks = [];
  let current = '';

  for (const word of words) {
    if ((current + ' ' + word).trim().length > maxLen) {
      if (current) chunks.push(current.trim());
      current = word;
    } else {
      current = (current + ' ' + word).trim();
    }
  }
  if (current) chunks.push(current.trim());
  return chunks;
}

async function createHebrewAudioFile(text, fileName) {
  const chunks = splitTextForTTS(text, 180);
  const buffers = [];

  for (const chunk of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=iw&client=tw-ob`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });
    if (!res.ok) {
      throw new Error(`TTS fetch failed: ${res.status}`);
    }
    buffers.push(Buffer.from(await res.arrayBuffer()));
  }

  const finalBuffer = Buffer.concat(buffers);
  const filePath = path.join(audioDir, fileName);
  fs.writeFileSync(filePath, finalBuffer);

  try {
    const now = Date.now();
    for (const file of fs.readdirSync(audioDir)) {
      const fPath = path.join(audioDir, file);
      if (now - fs.statSync(fPath).mtimeMs > 15 * 60 * 1000) {
        fs.unlinkSync(fPath);
      }
    }
  } catch (e) {}

  return `${PUBLIC_URL}/audio/${fileName}`;
}

async function transcribeWithGroq(audioBuffer) {
  const formData = new FormData();
  const blob = new Blob([audioBuffer], { type: 'audio/wav' });
  formData.append('file', blob, 'audio.wav');
  formData.append('model', 'whisper-large-v3');
  formData.append('language', 'he');
  formData.append('prompt', 'שיחת טלפון בעברית. שאלות ובקשות של משתמש.');

  const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` },
    body: formData
  });

  if (!response.ok) {
    throw new Error(`Groq Whisper error: ${response.status} - ${await response.text()}`);
  }

  const data = await response.json();
  return (data.text || '').trim();
}

async function askGroqChat(history) {
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: GROQ_CHAT_MODEL,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        ...history.slice(-10) // שומר עד 10 הודעות אחרונות לשיחה מהירה וממוקדת
      ],
      temperature: 0.3,
      max_tokens: 220
    })
  });

  if (!response.ok) {
    throw new Error(`Groq Chat error: ${response.status} - ${await response.text()}`);
  }

  const data = await response.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}

app.all('/yemot', upload.any(), async (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');

  const params = { ...req.query, ...req.body };
  const callId = params.ApiCallId || 'default_call';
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
        const downloadUrl = `https://www.call2all.co.il/ym/api/DownloadFile?token=${encodeURIComponent(token)}&path=${encodeURIComponent(yemotPath)}`;

        const fileRes = await fetch(downloadUrl);
        const contentType = fileRes.headers.get('content-type') || '';

        if (fileRes.ok && !contentType.includes('application/json') && !contentType.includes('text/html')) {
          audioBuffer = Buffer.from(await fileRes.arrayBuffer());
        }
      } catch (err) {
        console.error('Error downloading file from Yemot:', err);
      }
    }
  }

  // שלב 1: תחילת שיחה
  if (!audioBuffer) {
    conversations.set(callId, []);
    try {
      const welcomeUrl = await createHebrewAudioFile('שלום, במה אוכל לעזור? דברו לאחר הצליל.', `welcome_${Date.now()}.mp3`);
      return res.send(`read=f-${welcomeUrl}=user_audio,no,record`);
    } catch (e) {
      console.error('Welcome TTS Error:', e);
      return res.send('read=t-שלום במה אוכל לעזור דברו לאחר הצליל=user_audio,no,record');
    }
  }

  // שלב 2: תמלול ומענה
  try {
    const userText = await transcribeWithGroq(audioBuffer);
    console.log('User said (Groq Whisper):', userText);

    if (!userText || userText.length < 2) {
      const retryUrl = await createHebrewAudioFile('סליחה, לא שמעתי ברור. אנא חזרו על השאלה לאחר הצליל.', `retry_${Date.now()}.mp3`);
      return res.send(`read=f-${retryUrl}=user_audio,no,record`);
    }

    if (/^(ביי|להתראות|תודה ביי|סיים|ניתוק)$/i.test(userText.trim())) {
      conversations.delete(callId);
      return res.send('id_list_message=t-תודה שהתקשרתם, להתראות.&go_to_folder=hangup');
    }

    const history = conversations.get(callId) || [];
    history.push({ role: 'user', content: userText });

    const aiReply = (await askGroqChat(history)) || 'סליחה, לא הצלחתי לענות על כך.';
    console.log('AI Reply (Groq):', aiReply);

    history.push({ role: 'assistant', content: aiReply });
    conversations.set(callId, history);

    const fileName = `reply_${callId}_${Date.now()}.mp3`;
    const audioUrl = await createHebrewAudioFile(aiReply, fileName);
    console.log('Playing audio URL:', audioUrl);

    return res.send(`read=f-${audioUrl}=user_audio,no,record`);
  } catch (error) {
    console.error('Error:', error);
    return res.send('id_list_message=t-אירעה שגיאה זמנית.&go_to_folder=hangup');
  }
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
