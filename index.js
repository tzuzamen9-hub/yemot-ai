const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const port = process.env.PORT || 3000;

const PUBLIC_URL = process.env.PUBLIC_URL;
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // קול ברירת מחדל של ElevenLabs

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
  const response = await fetch(`https://elevenlabs.io{VOICE_ID}`, {
    method: 'POST',
    headers: {
      'xi-api-key': ELEVENLABS_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text: text,
      model_id: 'eleven_flash_v2_5',
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75
      }
    }),
  });

  if (!response.ok) {
    throw new Error(`ElevenLabs error: ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const filePath = path.join(audioDir, fileName);
  fs.writeFileSync(filePath, buffer);

  return `${PUBLIC_URL}/audio/${fileName}`;
}

app.all('/yemot', upload.any(), async (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');

  const callId = req.query.ApiCallId || req.body.ApiCallId || 'default_call';
  const audioFile = req.files && req.files.length > 0 ? req.files[0] : null;

  // שלב 1: תחילת שיחה
  if (!audioFile) {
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

  // שלב 2: קבלת השאלה ועיבוד ב-Gemini
  try {
    const history = conversations.get(callId) || [];
    const audioBase64 = audioFile.buffer.toString('base64');

    history.push({
      role: 'user',
      parts: [{ inlineData: { data: audioBase64, mimeType: audioFile.mimetype || 'audio/wav' } }]
    });

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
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
    console.error('Error:', error);
    return res.send('id_list_message=t-אירעה שגיאה זמנית.&go_to_folder=hangup');
  }
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
