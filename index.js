const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const port = process.env.PORT || 3000;
const PUBLIC_URL = process.env.PUBLIC_URL;
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const YEMOT_USER = (process.env.YEMOT_USER || '').trim();
const YEMOT_PASS = (process.env.YEMOT_PASS || '').trim();
const EDGE_VOICE = 'he-IL-HilaNeural'; // או 'he-IL-AvriNeural'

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

// 2. קבלת תשובה חכמה בעברית באמצעות מודל השפה של Groq

async function askGroqChat(history) {
  const groqChatUrl = ['https:/', 'api' + '.groq.com', 'openai', 'v1', 'chat', 'completions'].join('/');

  const response = await fetch(groqChatUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'qwen/qwen3.8-27b',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        ...history
      ],
      temperature: 0.3,
      max_tokens: 250
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq Chat error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return (data.choices?.[0]?.message?.content || '').trim();
}


// 3. המרת תשובה לקול (אופציונלי עם ElevenLabs)
async function textToSpeechFile(text, fileName) {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(EDGE_VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  const tempDir = path.join(audioDir, 'tmp_' + Date.now());
  fs.mkdirSync(tempDir, { recursive: true });

  try {
    const { audioFilePath } = await tts.toFile(tempDir, text);
    console.log('TTS created:', audioFilePath);

    const finalPath = path.join(audioDir, fileName);
    fs.renameSync(audioFilePath, finalPath);
    console.log('TTS moved to:', finalPath);

    // ניקוי תיקייה זמנית
    fs.rmSync(tempDir, { recursive: true, force: true });

    if (!fs.existsSync(finalPath)) {
      throw new Error('Audio file was not created: ' + finalPath);
    }

    // העלאה לימות
async function uploadToYemot(localFilePath, remoteFileName) {
  if (!YEMOT_USER || !YEMOT_PASS) {
    throw new Error('YEMOT_USER or YEMOT_PASS missing');
  }

  const token = `${YEMOT_USER}:${YEMOT_PASS}`;
  const yemotPath = `ivr2:api_audio/${remoteFileName}`;

  const form = new FormData();
  const fileBuffer = fs.readFileSync(localFilePath);
  const blob = new Blob([fileBuffer], { type: 'audio/mpeg' });
  form.append('token', token);
  form.append('path', yemotPath);
  form.append('convertAudio', '0');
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

  // משתמשים בנתיב שחזר מימות, בלי סיומת
  // לדוגמה: ivr/api_audio/welcome_xxx.mp3 → api_audio/welcome_xxx
  let path = data.path || `api_audio/${remoteFileName}`;
  path = path.replace(/^ivr\//, '');       // מסיר ivr/
  path = path.replace(/\.mp3$/i, '');      // מסיר .mp3

  console.log('Yemot play path:', path);
  return path;
}
  const text = await res.text();
  console.log('Yemot upload response:', text);

  // אם ההעלאה הצליחה – מחזירים את הנתיב לשימוש ב-read=f-
  // ימות מצפה לנתיב בלי "ivr2:" לפעמים, ולפעמים עם – ננסה את הצורה הפשוטה
  return `api_audio/${remoteFileName.replace('.mp3', '')}`;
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

   if (PUBLIC_URL) {
      try {
        const welcomeUrl = await textToSpeechFile('שלום, במה אוכל לעזור? דברו לאחר הצליל, לסיום הקש סולמית.', `welcome_${callId}.mp3`);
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

    const aiReply = await askGroqChat(history) || 'סליחה, לא הצלחתי לענות על כך.';
    console.log('AI Reply (Groq):', aiReply);

    history.push({ role: 'assistant', content: aiReply });
    conversations.set(callId, history);

    if (PUBLIC_URL) {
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
