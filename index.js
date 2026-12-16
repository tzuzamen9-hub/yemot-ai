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
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const YEMOT_USER = (process.env.YEMOT_USER || '').trim();
const YEMOT_PASS = (process.env.YEMOT_PASS || '').trim();
const VOICE_ID = '21m00Tcm4TlvDq8ikWAM';

const audioDir = path.join(__dirname, 'public', 'audio');
fs.mkdirSync(audioDir, { recursive: true });
app.use('/audio', express.static(audioDir));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const conversations = new Map();

function sanitizeForYemot(text) {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/["'=&.]/g, '')
    .trim();
}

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
  let mimeType = 'audio/wav';

  if (req.files && req.files.length > 0) {
    audioBuffer = req.files[0].buffer;
    mimeType = req.files[0].mimetype || 'audio/wav';
  }
  else if (params.user_audio || params.what) {
    const rawAudio = params.user_audio || params.what;
    const filePath = Array.isArray(rawAudio) ? rawAudio[rawAudio.length - 1] : rawAudio;

    console.log('Trying to download file:', filePath, 'User set:', !!YEMOT_USER, 'Pass set:', !!YEMOT_PASS);

    if (filePath && YEMOT_USER && YEMOT_PASS) {
      try {
        const yemotPath = filePath.startsWith('ivr2:') ? filePath : `ivr2:${filePath}`;
        const token = `${YEMOT_USER}:${YEMOT_PASS}`;
        const yemotBase = 'https://' + 'www.call2all.co.il/ym/api/DownloadFile';
        const downloadUrl = `${yemotBase}?token=${encodeURIComponent(token)}&path=${encodeURIComponent(yemotPath)}`;
        
        const fileRes = await fetch(downloadUrl);
        const contentType = fileRes.headers.get('content-type') || '';
        console.log('Yemot response status:', fileRes.status, 'Content-Type:', contentType);

        if (fileRes.ok && !contentType.includes('application/json') && !contentType.includes('text/html')) {
          audioBuffer = Buffer.from(await fileRes.arrayBuffer());
          console.log('Audio downloaded successfully! Size:', audioBuffer.length);
        } else {
          const errText = await fileRes.text();
          console.error('Yemot returned error instead of audio:', errText);
        }
      } catch (err) {
        console.error('Error downloading file from Yemot:', err);
      }
    }
  }

  // שלב 1: תחילת שיחה
  if (!audioBuffer) {
    conversations.set(callId, [
      {
        role: 'user',
        parts: [{ text: 'הנחיה למערכת: אתה עוזר קולי טלפוני בעברית. ענה תמיד בקצרה, במשפט אחד או שניים, בצורה ברורה וטבעית לדיבור.' }]
      },
      {
        role: 'model',
        parts: [{ text: 'מובן, אענה בקצרה ובעברית טבעית.' }]
      }
    ]);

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

  // שלב 2: עיבוד ב-Gemini
  try {
    const history = conversations.get(callId) || [];
    const audioBase64 = audioBuffer.toString('base64');

    history.push({
      role: 'user',
      parts: [{ inlineData: { data: audioBase64, mimeType } }]
    });

    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: history,
    });

    const aiReply = response.text || 'סליחה, לא הצלחתי להבין.';
    history.push({ role: 'model', parts: [{ text: aiReply }] });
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
    console.error('Gemini Error:', error);
    return res.send('id_list_message=t-אירעה שגיאה זמנית.&go_to_folder=hangup');
  }
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
