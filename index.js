const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const port = process.env.PORT || 3000;
const PUBLIC_URL = process.env.PUBLIC_URL;
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const ELEVENLABS_API_KEY = (process.env.ELEVENLABS_API_KEY || '').trim();
const YEMOT_USER = (process.env.YEMOT_USER || '').trim();
const YEMOT_PASS = (process.env.YEMOT_PASS || '').trim();
const VOICE_ID = '21m00Tcm4TlvDq8ikWAM';

const audioDir = path.join(__dirname, 'public', 'audio');
fs.mkdirSync(audioDir, { recursive: true });
app.use('/audio', express.static(audioDir));

const conversations = new Map();

const SYSTEM_PROMPT = `אתה עוזר קולי טלפוני חכם, אמין ומדויק בעברית.
ענה תמיד בעברית ברורה, קצרה ותמציתית (1 עד 3 משפטים), המתאימה להקראה בטלפון, ללא כוכביות, נקודות, סוגריים או רשימות.
אם השאלה לא ברורה, בקש בנימוס לחזור עליה.`;

function sanitizeForYemot(text) {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/["'=&.*#:;-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 1. תמלול ההקלטה בעברית באמצעות Whisper Large V3 של Groq
async function transcribeWithGroq(audioBuffer) {
  const groqAudioUrl = ['https:/', 'api' + '.groq.com', 'openai', 'v1', 'audio', 'transcriptions'].join('/');
  
  const formData = new FormData();
  const blob = new Blob([audioBuffer], { type: 'audio/wav' });
  formData.append('file', blob, 'audio.wav');
  formData.append('model', 'whisper-large-v3');
  formData.append('language', 'he'); // מיקוד מדויק בשפה העברית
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

// 2. קבלת תשובה חכמה בעברית באמצעות מודל השפה של Gemini
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();

async function askGeminiChat(history, retries = 3) {
  const model = 'gemini-3.8-flash'; // אפשר גם 'gemini-helium' או 'gemini-3.5-flash-lite'

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${GEMINI_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: model,
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              ...history
            ],
            temperature: 0.3,
            max_tokens: 250
          })
        }
      );

      if (response.status === 503 && attempt < retries) {
        console.log(`Gemini 503 – מנסה שוב (${attempt}/${retries})...`);
        await new Promise(r => setTimeout(r, 1500 * attempt)); // מחכה קצת יותר בכל ניסיון
        continue;
      }

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Gemini error: ${response.status} - ${errText}`);
      }

      const data = await response.json();
      return (data.choices?.[0]?.message?.content || '').trim();

    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 1500 * attempt));
    }
  }
}

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}

// 3. המרת תשובה לקול (אופציונלי עם ElevenLabs)
async function textToSpeechFile(text, fileName) {
  const elevenUrl = 'https://' + 'api.elevenlabs.io/v1/text-to-speech/' + VOICE_ID;
  const response = await fetch(elevenUrl, {
    method: 'POST',
    headers: {
      'xi-api-key': ELEVENLABS_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text: text,
      model_id: 'eleven_flash_v2_5',
      voice_settings: { stability: 0.5, similarity_boost: 0.75 }
    }),
  });

  if (!response.ok) throw new Error(`ElevenLabs error: ${response.statusText}`);

  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(path.join(audioDir, fileName), buffer);
  return `${PUBLIC_URL}/audio/${fileName}`;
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
        const yemotBase = 'https://' + 'www.call2all.co.il/ym/api/DownloadFile';
        const downloadUrl = `${yemotBase}?token=${encodeURIComponent(token)}&path=${encodeURIComponent(yemotPath)}`;
        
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

    if (ELEVENLABS_API_KEY && PUBLIC_URL) {
      try {
        const welcomeUrl = await textToSpeechFile('שלום, במה אוכל לעזור? דברו לאחר הצליל.', `welcome_${callId}.mp3`);
        return res.send(`read=f-${welcomeUrl}=user_audio,no,record`);
      } catch (e) {
        console.error('TTS Fallback:', e);
      }
    }
    return res.send('read=t-שלום במה אוכל לעזור דברו לאחר הצליל=user_audio,no,record');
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

    const aiReply = await askGeminiChat(history) || 'סליחה, לא הצלחתי לענות על כך.';
    console.log('AI Reply (Groq):', aiReply);

    history.push({ role: 'assistant', content: aiReply });
    conversations.set(callId, history);

    if (ELEVENLABS_API_KEY && PUBLIC_URL) {
      try {
        const fileName = `reply_${callId}_${Date.now()}.mp3`;
        const audioUrl = await textToSpeechFile(aiReply, fileName);
        return res.send(`read=f-${audioUrl}=user_audio,no,record`);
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
