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
const EDGE_VOICE = 'he-IL-HilaNeural';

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

async function askGroqChat(history) {
  const groqChatUrl = 'https://api.groq.com/openai/v1/chat/completions';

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

  let playPath = data.path || `api_audio/${remoteFileName}`;
  // data.path מגיע ככה: ivr/api_audio/xxx.mp3
  playPath = playPath.replace(/^ivr\//, '');     // → api_audio/xxx.mp3
  playPath = playPath.replace(/\.mp3$/i, '');    // → api_audio/xxx

  // ימות לרוב מצפה לנתיב שמתחיל ב-/
  playPath = '/' + playPath;                    // → /api_audio/xxx

  console.log('Yemot play path:', playPath);
  return playPath;

  console.log('Yemot play path:', playPath);
  return playPath;
}

async function textToSpeechFile(text, fileName) {
  const maxRetries = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const tempDir = path.join(audioDir, 'tmp_' + Date.now() + '_' + attempt);
    fs.mkdirSync(tempDir, { recursive: true });

    try {
      const tts = new MsEdgeTTS();
      await tts.setMetadata(EDGE_VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

      const { audioFilePath } = await tts.toFile(tempDir, text);
      console.log(`TTS created (attempt ${attempt}):`, audioFilePath);

      const finalPath = path.join(audioDir, fileName);
      fs.renameSync(audioFilePath, finalPath);
      console.log('TTS moved to:', finalPath);

      fs.rmSync(tempDir, { recursive: true, force: true });

      if (!fs.existsSync(finalPath) || fs.statSync(finalPath).size < 1000) {
        throw new Error('Audio file missing or too small');
      }

      const yemotPlayPath = await uploadToYemot(finalPath, fileName);
      console.log('Uploaded to Yemot path:', yemotPlayPath);
      return yemotPlayPath;

    } catch (err) {
      lastError = err;
      console.error(`TTS attempt ${attempt} failed:`, err.message);
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}

      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 500 * attempt)); // המתנה קצרה לפני ניסיון הבא
      }
    }
  }

  throw lastError || new Error('TTS failed after retries');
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
        const yemotBase = 'https://www.call2all.co.il/ym/api/DownloadFile';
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
        const welcomePath = await textToSpeechFile(
          'שלום, במה אוכל לעזור? דברו לאחר הצליל.',
          `welcome_${callId}.mp3`
        );
        return res.send(`read=f-${welcomePath}=user_audio,no,record`);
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
        const audioPath = await textToSpeechFile(aiReply, fileName);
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
