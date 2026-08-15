const fs = require('fs');
const path = require('path');

const scriptPath = path.join(__dirname, '..', 'public', 'script.js');
let content = fs.readFileSync(scriptPath, 'utf8');

// 1. Fix Auth State Check
content = content.replace("if (token) {", "if (currentUser) { // token logic removed due to HttpOnly");

// 2. Remove token logic from localStorage and fetch
content = content.replace(/localStorage\.setItem\('jwtToken',\s*data\.token\);/g, '');
content = content.replace(/let token = localStorage\.getItem\('jwtToken'\);/g, 'let token = null; // Legacy');
content = content.replace(/'Authorization':\s*`Bearer \$\{token\}`/g, '');
content = content.replace(/headers:\s*\{\s*'Content-Type':\s*'application\/json',\s*'Authorization':\s*`Bearer \$\{token\}`\s*\}/g, "headers: { 'Content-Type': 'application/json' }, credentials: 'include'");
content = content.replace(/headers:\s*\{\s*'Authorization':\s*`Bearer \$\{token\}`\s*\}/g, "credentials: 'include'");
content = content.replace(/,\s*\}/g, '}');

// 3. Remove DevTools trap
content = content.replace(/function detectDevTools\(\) \{[\s\S]*?\}\s*function triggerSecurityViolation\(\) \{[\s\S]*?\}/, 'function detectDevTools() { /* Removed */ }\nfunction triggerSecurityViolation() { /* Removed */ }');

// 4. Update innerHTML to textContent for question text
content = content.replace(/qTextDiv\.innerHTML = q\.question_text;/g, 'qTextDiv.textContent = q.question_text;');
content = content.replace(/span\.innerHTML = opt;/g, 'span.textContent = opt;');

// 5. Update options insertion for security
const oldOptionLogic = `q.options.forEach((opt, idx) => {
            if (!opt) return;
            const label = document.createElement('label');
            label.className = 'option-label';
            label.innerHTML = \`<input type="radio" name="q_\${index}" value="\${idx+1}"> \${opt}\`;`;
            
const newOptionLogic = `q.options.forEach((opt, idx) => {
            if (!opt) return;
            const label = document.createElement('label');
            label.className = 'option-label';
            const inp = document.createElement('input');
            inp.type = 'radio';
            inp.name = \`q_\${index}\`;
            inp.value = idx+1;
            label.appendChild(inp);
            const span = document.createElement('span');
            span.textContent = ' ' + opt;
            label.appendChild(span);`;

content = content.replace(oldOptionLogic, newOptionLogic);

// 6. Update toggleAuth syntax cleanly
const oldToggleAuth = `function toggleAuth(type) {
    const loginForm = document.getElementById('login-form');
    const registerForm = document.getElementById('register-form');
    const tabs = document.querySelectorAll('.auth-tab');
    const msg = document.getElementById('auth-message');
    msg.innerText = '';

    tabs.forEach(t => t.classList.remove('active'));
    
    if (type === 'login') {
        loginForm.classList.remove('hidden');
        registerForm.classList.add('hidden');
        tabs[0].classList.add('active');
    } else {
        registerForm.classList.remove('hidden');
        loginForm.classList.add('hidden');
        tabs[1].classList.add('active');
    }
}`;

const newToggleAuth = `function toggleAuth(type) {
    const loginForm = document.getElementById('login-form');
    const registerForm = document.getElementById('register-form');
    const verifyForm = document.getElementById('verify-form');
    const tabs = document.querySelectorAll('.auth-tab');
    const msg = document.getElementById('auth-message');
    msg.innerText = '';

    tabs.forEach(t => t.classList.remove('active'));
    
    if (type === 'login') {
        loginForm.classList.remove('hidden');
        registerForm.classList.add('hidden');
        if(verifyForm) verifyForm.classList.add('hidden');
        tabs[0].classList.add('active');
    } else if (type === 'register') {
        registerForm.classList.remove('hidden');
        loginForm.classList.add('hidden');
        if(verifyForm) verifyForm.classList.add('hidden');
        tabs[1].classList.add('active');
    } else if (type === 'verify') {
        if(verifyForm) verifyForm.classList.remove('hidden');
        registerForm.classList.add('hidden');
        loginForm.classList.add('hidden');
    }
}`;

content = content.replace(oldToggleAuth, newToggleAuth);

// 7. Fix login-form listener credentials
content = content.replace(
    "body: JSON.stringify({ email, password, deviceId: currentDeviceId })",
    "body: JSON.stringify({ email, password, deviceId: currentDeviceId }), credentials: 'include'"
);

// 8. Switch register submit to switch to verify-form instead of login-form
content = content.replace(
    "if (data.success) {\n            toggleAuth('login');",
    "if (data.success) {\n            document.getElementById('verify-email').value = document.getElementById('reg-email').value;\n            toggleAuth('verify');\n            document.getElementById('auth-message').innerHTML = '<span style=\"color:var(--success);\">OTP sent to your email.</span>';\n            return;"
);


// 9. Append new UI functions (Verify Email, Telegram Linking, Reveal Answers)
const appendContent = `

// --- SECURITY OVERHAUL ADDITIONS ---

document.addEventListener('DOMContentLoaded', () => {
    // 1. Email Verification Form
    const verifyForm = document.getElementById('verify-form');
    if (verifyForm) {
        verifyForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const email = document.getElementById('verify-email').value;
            const otp = document.getElementById('verify-otp').value;
            
            showGlobalLoader("Verifying OTP...");
            try {
                const res = await fetch('/api/auth/verify-email', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email, otp })
                });
                const data = await res.json();
                hideGlobalLoader();
                
                if (data.success) {
                    toggleAuth('login');
                    document.getElementById('auth-message').innerHTML = '<span style="color:var(--success);">Verified! You can now log in.</span>';
                } else {
                    document.getElementById('auth-message').innerHTML = \`<span style="color:var(--error);">\${data.message}</span>\`;
                }
            } catch(e) {
                hideGlobalLoader();
                document.getElementById('auth-message').innerHTML = '<span style="color:var(--error);">Error verifying.</span>';
            }
        });
    }
});

// Telegram Verification Initiation
async function initiateTelegramVerification() {
    showGlobalLoader('Generating secure link...');
    try {
        const res = await fetch('/api/auth/telegram/link', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include'
        });
        const data = await res.json();
        hideGlobalLoader();
        if (data.success) {
            document.getElementById('telegram-link-btn').href = data.link;
            document.getElementById('telegram-modal').style.display = 'flex';
        } else {
            alert(data.message || 'Failed to generate link. Try again.');
        }
    } catch(e) {
        hideGlobalLoader();
        alert('Server error.');
    }
}

// 2. Fetch Answer Reveal (Overrides checkAnswer in script.js)
window.checkAnswer = async function(btn, questionId, selectedIdx, correctIdx, qObj) {
    if (btn.parentElement.classList.contains('answered')) return; // Already answered
    
    showGlobalLoader("Verifying...");
    // Fetch Answer from gated endpoint
    try {
        const res = await fetch(\`/api/questions/\${questionId}/reveal\`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include'
        });
        const data = await res.json();
        hideGlobalLoader();
        
        if (!data.success) {
            alert('Failed to reveal answer. ' + (data.message || ''));
            return;
        }
        
        const qData = data.data; // { correct_answer_option, final_answer_key, toppers_explanation_marathi, options_explanation }
        const actualCorrectIdx = (qData.final_answer_key || qData.correct_answer_option) - 1;
        
        const parent = btn.parentElement;
        parent.classList.add('answered');
        const buttons = parent.querySelectorAll('.option-btn');
        
        // Highlight correct and wrong
        buttons.forEach((b, i) => {
            b.classList.remove('selected', 'correct', 'wrong');
            if (i === actualCorrectIdx) {
                b.classList.add('correct');
            } else if (i === selectedIdx && selectedIdx !== actualCorrectIdx) {
                b.classList.add('wrong');
            }
            b.style.pointerEvents = 'none';
        });
        
        // Render Explanation
        const expDiv = parent.parentElement.querySelector('.explanation-div');
        if (expDiv) {
            let expHtml = '<h4>Explanation / स्पष्टीकरण</h4>';
            if (qData.toppers_explanation_marathi && qData.toppers_explanation_marathi !== 'null') {
                expHtml += \`<p class="topper-exp">\${qData.toppers_explanation_marathi.replace(/\\n/g, '<br>')}</p>\`;
            }
            if (qData.options_explanation && typeof qData.options_explanation === 'object') {
                expHtml += '<ul style="margin-top: 10px; font-size: 0.95rem; color: var(--text-color);">';
                for (const [key, val] of Object.entries(qData.options_explanation)) {
                    if (val && val !== 'null') {
                        expHtml += \`<li style="margin-bottom: 5px;"><strong>\${key}:</strong> \${val}</li>\`;
                    }
                }
                expHtml += '</ul>';
            }
            
            if (expHtml === '<h4>Explanation / स्पष्टीकरण</h4>') {
                expHtml += '<p>No explanation available for this question.</p>';
            }
            expDiv.innerHTML = expHtml;
            expDiv.style.display = 'block';
        }
        
        // Save Progress
        const isCorrect = (selectedIdx === actualCorrectIdx);
        saveProgress(qObj.year_exam, qObj.subject, questionId, isCorrect);
        
    } catch(e) {
        hideGlobalLoader();
        alert('Server error.');
    }
};
`;

content = content + appendContent;

// 10. Append Telegram verify button to profile modal
content = content.replace(
    /let profileHtml = `/, 
    `let profileHtml = \`
    <div style="text-align:center; margin-bottom: 15px;">
        \${currentUser.telegramVerified 
            ? '<span class="badge" style="background:var(--success);">Telegram Linked ✓</span>' 
            : '<button class="btn btn-primary" onclick="initiateTelegramVerification()">Link Telegram Account</button>'}
    </div>
    `
);

fs.writeFileSync(scriptPath, content, 'utf8');
console.log("Successfully rebuilt script.js!");
