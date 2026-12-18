const express = require('express');
const fs = require('fs');
const path = require('path');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const app = express();
const PORT = process.env.PORT || 3000;

// 1. תמלול ההקלטה של המאזין בעזרת Groq Whisper
async function transcribeWithGroq(audioUrl) {
  const audioResponse = await fetch(audioUrl);
  if (!audioResponse.ok) throw new Error(`Failed to download audio: ${audioResponse.status}`);
  const audioBuffer = await audioResponse.arrayBuffer();

  const formData = new FormData();
  formData.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'recording.wav');
  formData.append('model', 'whisper-large-v3');
  formData.append('language', 'he');

  const groqAudioUrl = ['https:/', 'api' + '.groq.com', 'openai', 'v1', 'audio', 'transcriptions'].join('/');
  const response = await fetch(groqAudioUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
    },
    body: formData
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq Whisper error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return data.text;
}

// 2. קבלת תשובה חכמה מ-Groq
async function askGroqChat(userText) {
  if (!GEMINI_API_KEY) {
    throw new Error('Missing GEMINI_API_KEY in Render environment variables');
  }

  const url = `https://googleapis.comgemini-3.8-flash{GEMINI_API_KEY}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: 'אתה עוזר קולי חכם בטלפון. ענה בעברית ברורה, טבעית וקצרה (עד 3 משפטים), ללא סימני עיצוב כמו כוכביות או סולמיות.' }]
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userText }]
        }
      ]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini API error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return reply ? reply.trim() : 'מצטער, לא הצלחתי לנסח תשובה.';
}
    },
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
        messages: [
        {
          role: 'system',
          content: 'ענה בעברית ברורה, טבעית ותמציתית תוך משפט אחד או שניים. אל תשתמש בכוכביות, סולמיות או סימנים מיוחדים.'
        },
        {
          role: 'user',
          content: userQuestion
        }
      ],
      max_tokens: 1500,
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq Chat error: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return data.choices[0].message.content;
}

// 3. יצירת קובץ שמע והעלאתו לימות המשיח
async function createAndUploadAudio(text, callId) {
  const cleanText = text
    .replace(/[*#_~`"'()[\]{}]/g, ' ')
    .replace(/\n+/g, '. ')
    .replace(/\s+/g, ' ')
    .trim();

  const tempDir = '/tmp';
  const tts = new MsEdgeTTS();
  // לקול גברי החלף ל-'he-IL-AvriNeural'
  await tts.setMetadata('he-IL-HilaNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioFilePath } = await tts.toFile(tempDir, cleanText);

  const mp3Buffer = fs.readFileSync(audioFilePath);
  fs.unlinkSync(audioFilePath); // מחיקת הקובץ הזמני מהשרת

  // שם קובץ ייחודי לפי מזהה השיחה כדי למנוע התנגשות בין מאזינים
  const safeFileName = `ai_${String(callId || Date.now()).replace(/[^a-zA-Z0-9]/g, '')}`;
  const yemotUploadUrl = ['https:/', 'www.call2all' + '.co.il', 'ym', 'api', 'UploadFile'].join('/');

  const form = new FormData();
  form.append('token', process.env.YEMOT_TOKEN);
  form.append('path', `ivr2:/3/${safeFileName}.wav`);
  form.append('convertAudio', '1'); // מבקש מימות המשיח להמיר אוטומטית לפורמט טלפוניה צלול
  form.append('file', new Blob([mp3Buffer], { type: 'audio/mpeg' }), `${safeFileName}.mp3`);

  const uploadRes = await fetch(yemotUploadUrl, {
    method: 'POST',
    body: form
  });

  const uploadData = await uploadRes.json();
  if (uploadData.responseStatus !== 'OK') {
    throw new Error(`Yemot UploadFile error: ${JSON.stringify(uploadData)}`);
  }

  return `/3/${safeFileName}`;
}

// 4. נקודת הכניסה עבור ימות המשיח
app.all('/', async (req, res) => {
  try {
    const params = { ...req.query, ...req.body };
    const { ApiCallId, what } = params;

    // שלב א: הקלטת השאלה מהמאזין
    if (!what) {
      return res.send('read=f-M0000=what,yes,record,3,15,3,no,no');
    }

    // שלב ב: בניית קישור ההקלטה של ימות המשיח ותמלול
    const yemotToken = process.env.YEMOT_TOKEN;
    const downloadUrl = ['https:/', 'www.call2all' + '.co.il', 'ym', 'api', 'DownloadFile'].join('/') +
      `?token=${encodeURIComponent(yemotToken)}&path=ivr2:${encodeURIComponent(what)}`;

    const userText = await transcribeWithGroq(downloadUrl);
    console.log('User said:', userText);

    // שלב ג: קבלת תשובה ויצירת קובץ הקלטה בימות המשיח
    const aiReply = await askGroqChat(userText);
    console.log('AI reply:', aiReply);

    const yemotAudioPath = await createAndUploadAudio(aiReply, ApiCallId);

    // השמעת הקובץ שהועלה וחזרה להקלטת שאלה נוספת
    return res.send(`id_list_message=f-${yemotAudioPath}&go_to_folder=/3`);

  } catch (error) {
    console.error('Error:', error);
    return res.send('id_list_message=t-אירעה שגיאה בעיבוד הבקשה, אנא נסו שוב.');
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
