const express = require('express');
const axios = require('axios');
const FormData = require('form-data');
const Groq = require('groq-sdk');

const app = express();
const PORT = process.env.PORT || 3000;

// אתחול Groq - יש להגדיר GROQ_API_KEY במשתני הסביבה ב-Render
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

app.get('/yemot-ai', async (req, res) => {
    try {
        // קבלת פרמטרים מימות המשיח (למשל משלוחת הקלטה או זיהוי דיבור)
        const { ApiPhone, ApiDid, question } = req.query;

        // שלב 1: בדיקה אם התקבל טקסט ישיר או נתיב לקובץ הקלטה
        // בימות המשיח, כאשר מוגדר record או stt, הפרמטר question יכיל את הטקסט או קישור להקלטה
        if (!question) {
            // אם עדיין אין שאלה, מבקשים מימות המשיח להקליט את המשתמש ולשלוח חזרה לכאן
            return res.send('read=t-אנא אמור את שאלתך לאחר הצפצוף=question,no,record,1,15,7,yes,no');
        }

        let userText = question;

        // שלב 2: אם ימות המשיח שלחו קישור להקלטה (wav), נוריד ונתמלל דרך Groq Whisper
        if (question.startsWith('http')) {
            const audioResponse = await axios.get(question, { responseType: 'stream' });
            
            const transcription = await groq.audio.transcriptions.create({
                file: audioResponse.data,
                model: 'whisper-large-v3',
                language: 'he', // הגדרת שפה לעברית לשיפור הדיוק
            });
            
            userText = transcription.text;
        }

        // שלב 3: שליחת הטקסט למודל השפה של Groq לקבלת תשובה
        const chatCompletion = await groq.chat.completions.create({
            messages: [
                {
                    role: 'system',
                    content: 'אתה עוזר קולי במערכת טלפונית. ענה בעברית ברורה, קצרה ועניינית, ללא סימני פיסוק מיוחדים, כוכביות או אימוג׳ים שעלולים להפריע להקראה קולית.'
                },
                {
                    role: 'user',
                    content: userText
                }
            ],
            model: 'llama-3.3-70b-versatile', // או כל מודל פעיל אחר ב-Groq
            max_tokens: 300,
        });

        let aiReply = chatCompletion.choices[0]?.message?.content || 'מצטער, לא הצלחתי לעבד את הבקשה.';

        // ניקוי תווים שעלולים לשבור את הפקודה של ימות המשיח (כמו מקפים, גרשיים או ירידות שורה)
        aiReply = aiReply
            .replace(/[\r\n]+/g, ' ')
            .replace(/[-="']/g, '')
            .trim();

        // שלב 4: החזרת התשובה כהקראת טקסט (TTS) לימות המשיח ושאלה נוספת בלולאה
        return res.send(`read=t-${aiReply}. לשאלה נוספת דבר כעת=question,no,record,1,15,7,yes,no`);

    } catch (error) {
        console.error('Error:', error);
        return res.send('id_list_message=t-אירעה שגיאה בחיבור לשרת, אנא נסה שוב מאוחר יותר.&go_to_folder=/');
    }
});

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
