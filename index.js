const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const port = process.env.PORT || 3000;

const PUBLIC_URL = process.env.PUBLIC_URL;
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const XAI_API_KEY = process.env.XAI_API_KEY;
const GROK_MODEL = process.env.GROK_MODEL || 'grok-3-mini';
const VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // קול ברירת מחדל של ElevenLabs

const audioDir = path.join(__dirname, 'public', 'audio');
fs.mkdirSync(audioDir, { recursive: true });
app.use('/audio', express.static(audioDir));

const conversations = new Map();
const MAX_HISTORY_MESSAGES = 20;
const AUDIO_MAX_AGE_MS = 15 * 60 * 1000; // 15 דקות

function sanitizeForYemot(text) {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/["'=&.]/g, '')
    .trim();
}

function trimHistory(messages) {
  if (messages.length <= MAX_HISTORY_MESSAGES + 1) return messages;
  const systemMsg = messages[0];
  const recentMsgs = messages.slice(-MAX_HISTORY_MESSAGES);
  return [systemMsg, ...recentMsgs];
}

// ניקוי קבצי אודיו ישנים כדי לא למלא את הדיסק
function cleanupOldAudioFiles() {
  fs.readdir(audioDir, (err, files) => {
    if (err) return console.error('Audio cleanup read error:', err);
    const now = Date.now();
    for (const file of files) {
      const filePath = path.join(audioDir, file);
      fs.stat(filePath, (statErr, stats) => {
        if (statErr) return;
        if (now - stats.mtimeMs > AUDIO_MAX_AGE_MS) {
          fs.unlink(filePath, (unlinkErr) => {
            if (unlinkErr) console.error('Failed to delete old audio:', file, unlinkErr);
          });
        }
      });
    }
  });
}

setInterval(cleanupOldAudioFiles, 5 * 60 * 1000);

async function textToSpeechFile(text, fileName) {
  const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}`, {
    method: 'POST',
    headers: {
      'xi-api-key': ELEVENLABS_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text,
      model_id: 'eleven_flash_v2_5',
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75,
      },
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    throw new Error(`ElevenLabs error: ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const filePath = path.join(audioDir, fileName);
  fs.writeFileSync(filePath, buffer);

  return `${PUBLIC_URL}/audio/${fileName}`;
}

async function askGrok(messages) {
  if (!XAI_API_KEY) {
    throw new Error('Missing XAI_API_KEY');
  }

  const response = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${XAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: GROK_MODEL,
      messages,
      temperature: 0.7,
    }),
    signal: AbortSignal.timeout(12000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`xAI Grok error: ${response.status} ${response.statusText} - ${errText}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content?.trim() || 'סליחה, לא הצלחתי להבין.';
}

app.all('/yemot', upload.any(), async (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');

  const callId = req.query.ApiCallId || req.body.ApiCallId || 'default_call';
  const audioFile = req.files && req.files.length > 0 ? req.files[0] : null;

  // שלב 1: תחילת שיחה
  if (!audioFile) {
    conversations.set(callId, [
      {
        role: 'system',
        content:
          'אתה עוזר קולי טלפוני בעברית. ענה תמיד בקצרה, במשפט אחד או שניים, בצורה ברורה וטבעית לדיבור ללא סימני פיסוק מיוחדים או אימוג׳ים.',
      },
    ]);

    if (ELEVENLABS_API_KEY && PUBLIC_URL) {
      try {
        const welcomeUrl = await textToSpeechFile(
          'שלום, במה אוכל לעזור? דברו לאחר הצליל.',
          `welcome_${callId}_${Date.now()}.mp3`
        );
        return res.send(`read=f-${welcomeUrl}=user_audio,no,record`);
      } catch (e) {
        console.error('TTS Fallback:', e);
      }
    }

    return res.send('read=t-שלום במה אוכל לעזור דברו לאחר הצליל=user_audio,no,record');
  }

  // שלב 2: קבלת הקלטה ועיבוד ב-Grok
  try {
    let history = conversations.get(callId) || [
      {
        role: 'system',
        content:
          'אתה עוזר קולי טלפוני בעברית. ענה תמיד בקצרה, במשפט אחד או שניים, בצורה ברורה וטבעית לדיבור ללא סימני פיסוק מיוחדים או אימוג׳ים.',
      },
    ];

    // שים לב: אם ימות המשיח שולחת קובץ שמע ולא טקסט מתומלל, יש צורך בשירות STT (כגון Whisper / Deepgram / Google STT)
    // כדי להמיר את audioFile.buffer לטקסט לפני השליחה ל-Grok.
    const userTranscript =
      req.body.transcription ||
      req.query.transcription ||
      `[התקבלה הקלטה קולית בשם ${audioFile.originalname || 'audio'} בגודל ${audioFile.size} בתים]`;

    history.push({
      role: 'user',
      content: userTranscript,
    });

    history = trimHistory(history);

    const aiReply = await askGrok(history);

    history.push({
      role: 'assistant',
      content: aiReply,
    });

    conversations.set(callId, trimHistory(history));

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
