const axios = require('axios');

// Supported models based on user preference (falling back to standard models)
const defaultModels = [
    "gemini-1.5-flash", 
    "gemini-1.5-pro", 
    "gemini-1.5-flash-8b"
];

const MODELS = process.env.GEMINI_MODELS ? process.env.GEMINI_MODELS.split(',').map(m => m.trim()).filter(Boolean) : defaultModels;

// Initialize State
let apiKeys = [];
let keyState = {}; // { 'key': { 'model': { status: 'Initialized', lastUsed: timestamp } } }

function initializeKeys() {
    if (apiKeys.length === 0 && process.env.GEMINI_API_KEYS) {
        apiKeys = process.env.GEMINI_API_KEYS.split(',').map(k => k.trim()).filter(k => k);
        apiKeys.forEach(key => {
            keyState[key] = {};
            MODELS.forEach(model => {
                keyState[key][model] = {
                    status: 'Initialized',
                    lastUsed: null
                };
            });
        });
    }
}

// Simple sleep utility
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function getNextAvailableKeyAndModel() {
    initializeKeys();
    if (apiKeys.length === 0) {
        throw new Error("No GEMINI_API_KEYS configured in environment variables.");
    }

    // Find first key and model combination that is not exhausted
    for (let key of apiKeys) {
        for (let model of MODELS) {
            if (keyState[key] && keyState[key][model]) {
                const status = keyState[key][model].status;
                if (!status.includes("429")) {
                    return { key, model };
                }
            }
        }
    }
    
    // If all are exhausted, reset them all (to retry after cooldown)
    console.log("[AI Service] All keys exhausted (429). Resetting state for retry.");
    apiKeys.forEach(key => {
        MODELS.forEach(model => {
            keyState[key][model].status = 'Initialized';
        });
    });
    
    return { key: apiKeys[0], model: MODELS[0] };
}

function updateModelState(key, model, status) {
    if (keyState[key] && keyState[key][model]) {
        keyState[key][model].status = status;
        keyState[key][model].lastUsed = new Date();
    }
}

async function fixQuestionWithAI(questionData, imageBase64) {
    const prompt = `You are an expert MPSC mentor and state topper. 
Verify and correct this MPSC question data.
If there is an image, refer to it to correct the text.
CRITICAL INSTRUCTION: DO NOT blindly trust the 'Current Final Answer Key', 'Current Explanation' or 'Options'. 
Solve the question yourself independently first, regardless of the subject (History, Geography, Science, Math, etc.). 
If the 'Current Final Answer Key' is incorrect, completely ignore it and provide the REAL correct answer option (1-4).
If the explanation is wrong, rewrite it to be a VERY DEEP, EXHAUSTIVE, and COMPLETE explanation in Marathi (at least 200 words).
If the options are wrong, fix them. If the correct answer is wrong, fix it.
DO NOT provide any study advice. Provide factual, strictly accurate explanations.

Current Data:
- Question Text (Marathi): ${questionData.text}
- Options: ${JSON.stringify(questionData.options)}
- Current Final Answer Key (Option index 1-4): ${questionData.correct_answer_option || questionData.final_answer_key}
- Current Explanation: ${questionData.toppers_explanation_marathi}
- Current Options Explanation: ${JSON.stringify(questionData.options_explanation)}

Output STRICTLY as a JSON object with NO markdown formatting:
{
  "fixed_text": "Corrected question text in Marathi",
  "fixed_options": ["option 1", "option 2", "option 3", "option 4"],
  "correct_answer_option": "Correct option integer (1-4)",
  "fixed_explanation": "Deep Marathi explanation covering why the answer is correct and others are wrong",
  "fixed_options_explanation": ["explanation for option 1", "explanation for option 2", "explanation for option 3", "explanation for option 4"]
}`;

    let attempts = 0;
    let lastError = null;

    while (attempts < 3) {
        const { key, model } = getNextAvailableKeyAndModel();
        
        console.log(`[AI Service] Attempt ${attempts+1} using ${model} ...`);

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        
        let parts = [];
        if (imageBase64) {
            parts.push({
                inlineData: {
                    mimeType: "image/jpeg",
                    data: imageBase64
                }
            });
        }
        parts.push({ text: prompt });

        const payload = {
            contents: [{ parts: parts }],
            generationConfig: {
                temperature: 0.1,
                responseMimeType: "application/json"
            }
        };

        try {
            const resp = await axios.post(url, payload, {
                headers: { 'Content-Type': 'application/json' },
                timeout: 30000 // 30s timeout
            });

            updateModelState(key, model, "Success");

            const data = resp.data;
            if (!data.candidates || data.candidates.length === 0) {
                throw new Error("Empty candidates in response");
            }
            const candidate = data.candidates[0];
            
            if (candidate.finishReason === 'SAFETY') {
                throw new Error("BLOCKED BY SAFETY FILTERS");
            }

            if (!candidate.content || !candidate.content.parts) {
                throw new Error("Missing 'parts' in response");
            }

            const textOut = candidate.content.parts[0].text;
            
            // Clean markdown if present
            let cleanText = textOut.trim();
            if (cleanText.startsWith('\`\`\`json')) cleanText = cleanText.substring(7);
            if (cleanText.endsWith('\`\`\`')) cleanText = cleanText.substring(0, cleanText.length - 3);
            
            const parsed = JSON.parse(cleanText.trim());
            return parsed;

        } catch (error) {
            if (error.response) {
                const status = error.response.status;
                if (status === 429) {
                    console.log(`[AI Service] ERROR 429 on ${model}. Rotating model/key.`);
                    updateModelState(key, model, "Exhausted (Code 429)");
                } else if (status === 503) {
                    console.log(`[AI Service] ERROR 503 on ${model}. High demand. Waiting...`);
                    lastError = "Model is currently experiencing high demand (503).";
                    await sleep(10000); // wait 10 seconds on 503
                    attempts++;
                } else {
                    console.error(`[AI Service] API Error ${status}: ${JSON.stringify(error.response.data)}`);
                    lastError = `API Error ${status}`;
                    attempts++;
                    await sleep(2000);
                }
            } else {
                console.error(`[AI Service] Network/Parsing Error: ${error.message}`);
                lastError = error.message;
                attempts++;
                await sleep(2000);
            }
        }
    }

    throw new Error(`Failed after 3 attempts. Last error: ${lastError}`);
}

module.exports = {
    fixQuestionWithAI
};
