const axios = require('axios');

const defaultModels = [
    "gemini-1.5-flash", 
    "gemini-1.5-pro", 
    "gemini-1.5-flash-8b"
];

const MODELS = process.env.GEMINI_MODELS ? process.env.GEMINI_MODELS.split(',').map(m => m.trim()).filter(Boolean) : defaultModels;

// Track API Keys and Models
let apiKeys = [];
let keyState = {}; // { 'key': { 'model': { lastUsed: timestamp, cooldownUntil: timestamp, rpmDelayMs: 4000 } } }
let keysInitialized = false;

function getRpmDelayMs(modelName) {
    const name = modelName.toLowerCase();
    if (name.endsWith('lite') || name.endsWith('flash-lite')) {
        return Math.ceil(60000 / 15); // 15 RPM -> 4000ms
    } else if (name.endsWith('flash')) {
        return Math.ceil(60000 / 5);  // 5 RPM -> 12000ms
    } else {
        return Math.ceil(60000 / 2);  // 2 RPM -> 30000ms (default/pro)
    }
}

function initializeKeys() {
    if (!keysInitialized && process.env.GEMINI_API_KEYS) {
        apiKeys = process.env.GEMINI_API_KEYS.split(',').map(k => k.trim()).filter(k => k);
        apiKeys.forEach(key => {
            keyState[key] = {};
            MODELS.forEach(model => {
                keyState[key][model] = {
                    lastUsed: 0,
                    cooldownUntil: 0,
                    rpmDelayMs: getRpmDelayMs(model)
                };
            });
        });
        keysInitialized = true;
    }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function getNextAvailableKeyAndModel() {
    initializeKeys();
    if (apiKeys.length === 0) {
        throw new Error("No GEMINI_API_KEYS configured.");
    }

    const now = Date.now();
    let bestKey = null;
    let bestModel = null;
    let minWaitTime = Infinity;

    for (let key of apiKeys) {
        for (let model of MODELS) {
            const state = keyState[key][model];
            
            // If model is on 429 cooldown, skip unless it's the only choice and we calculate wait time
            let waitTime = 0;
            if (now < state.cooldownUntil) {
                waitTime = state.cooldownUntil - now;
            }

            // Also add RPM delay if needed
            const timeSinceLastUse = now - state.lastUsed;
            if (timeSinceLastUse < state.rpmDelayMs) {
                const rpmWait = state.rpmDelayMs - timeSinceLastUse;
                waitTime = Math.max(waitTime, rpmWait);
            }

            if (waitTime === 0) {
                return { key, model, waitTime: 0 }; // Ready immediately!
            }

            if (waitTime < minWaitTime) {
                minWaitTime = waitTime;
                bestKey = key;
                bestModel = model;
            }
        }
    }

    // None are ready immediately, return the one that will be ready first
    return { key: bestKey, model: bestModel, waitTime: minWaitTime };
}

function updateModelState(key, model, status) {
    if (keyState[key] && keyState[key][model]) {
        keyState[key][model].lastUsed = Date.now();
        if (status === "Exhausted") {
            // 60 second cooldown on 429
            keyState[key][model].cooldownUntil = Date.now() + 60000;
        }
    }
}

async function fixQuestionWithAI(questionData, imageBase64, onChunk) {
const prompt = `You are an expert MPSC mentor and state topper. 
Verify and correct this MPSC question data.
If there is an image, refer to it to correct the text.
CRITICAL INSTRUCTION: DO NOT blindly trust the 'Current Final Answer Key', 'Current Explanation' or 'Options'. 
Solve the question yourself independently first, regardless of the subject (History, Geography, Science, Math, etc.). 
If the 'Current Final Answer Key' is incorrect, completely ignore it and provide the REAL correct answer option (1-4).
If the explanation is wrong, rewrite it to be a VERY DEEP, EXHAUSTIVE, and COMPLETE explanation in Marathi (at least 200 words).
If the options are wrong, fix them. If the correct answer is wrong, fix it.

CRITICAL INSTRUCTION FOR INCORRECT QUESTIONS:
If NO option is correct, OR if MULTIPLE options are correct (which means MPSC should cancel the question), set "correct_answer_option": "#". 
In the "fixed_explanation", explicitly state "हा प्रश्न MPSC कडून रद्द करण्यात आला आहे कारण..." (This question is cancelled by MPSC because...) and clearly explain the ACTUAL correct answer or point out the multiple correct options.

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
  "correct_answer_option": "Correct option integer (1-4) or '#'",
  "fixed_explanation": "Deep Marathi explanation covering why the answer is correct and others are wrong",
  "fixed_options_explanation": ["explanation for option 1", "explanation for option 2", "explanation for option 3", "explanation for option 4"]
}`;

    let attempts = 0;
    let lastError = null;

    while (attempts < 3) {
        const { key, model, waitTime } = getNextAvailableKeyAndModel();
        
        if (waitTime > 0) {
            if (onChunk) onChunk(`\n[System] Waiting ${Math.round(waitTime/1000)}s for RPM limit on ${model}...\n`);
            await sleep(waitTime);
        }

        const keySuffix = key.substring(key.length - 4);
        if (onChunk) onChunk(`\n[System] Attempt ${attempts+1} | Model: ${model} | Key: ...${keySuffix}\nAI Thinking:\n`);

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?key=${key}`;
        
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
                responseType: 'stream',
                timeout: 30000
            });

            updateModelState(key, model, "Success");

            let fullText = "";
            
            // Read SSE stream properly with a buffer
            await new Promise((resolve, reject) => {
                let buffer = '';
                resp.data.on('data', chunk => {
                    buffer += chunk.toString();
                    let lines = buffer.split('\n');
                    buffer = lines.pop(); // keep incomplete line
                    
                    for (let line of lines) {
                        line = line.trim();
                        if (line.startsWith('data: ')) {
                            const dataStr = line.substring(6).trim();
                            if (!dataStr) continue;
                            try {
                                const data = JSON.parse(dataStr);
                                if (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) {
                                    const textChunk = data.candidates[0].content.parts[0].text;
                                    fullText += textChunk;
                                    if (onChunk) onChunk(textChunk);
                                }
                            } catch (e) { }
                        }
                    }
                });
                resp.data.on('end', () => {
                    if (buffer.trim().startsWith('data: ')) {
                        try {
                            const data = JSON.parse(buffer.trim().substring(6).trim());
                            if (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) {
                                fullText += data.candidates[0].content.parts[0].text;
                            }
                        } catch(e) {}
                    }
                    resolve();
                });
                resp.data.on('error', reject);
            });

            let cleanText = fullText.trim();
            if (cleanText.startsWith('\`\`\`json')) cleanText = cleanText.substring(7);
            if (cleanText.endsWith('\`\`\`')) cleanText = cleanText.substring(0, cleanText.length - 3);
            
            const firstBrace = cleanText.indexOf('{');
            const lastBrace = cleanText.lastIndexOf('}');
            if (firstBrace !== -1 && lastBrace !== -1) {
                cleanText = cleanText.substring(firstBrace, lastBrace + 1);
            }
            
            const parsed = JSON.parse(cleanText.trim());
            if (onChunk) onChunk(`\n\n[System] Done!\n`);
            return parsed;

        } catch (error) {
            if (error.response) {
                const status = error.response.status;
                if (status === 429) {
                    if (onChunk) onChunk(`\n[System] ERROR 429 on ${model}. Rotating model/key...`);
                    updateModelState(key, model, "Exhausted");
                } else if (status === 503) {
                    if (onChunk) onChunk(`\n[System] ERROR 503 on ${model}. High demand. Waiting...`);
                    lastError = "Model is currently experiencing high demand (503).";
                    await sleep(10000);
                    attempts++;
                } else {
                    lastError = `API Error ${status}`;
                    attempts++;
                    await sleep(2000);
                }
            } else {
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
