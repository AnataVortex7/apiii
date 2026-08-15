const fs = require('fs');
const path = require('path');

const scriptPath = path.join(__dirname, '..', 'public', 'script.js');
let content = fs.readFileSync(scriptPath, 'utf8');

// 1. Add toggleAuth logic to handle verify-form
content = content.replace(/function toggleAuth\(type\) \{[\s\S]*?loginForm\.classList\.add\('hidden'\);[\s\S]*?\}/, `function toggleAuth(type) {
    const loginForm = document.getElementById('login-form');
    const registerForm = document.getElementById('register-form');
    const verifyForm = document.getElementById('verify-form');
    const tabs = document.querySelectorAll('.auth-tab');
    document.getElementById('auth-message').innerText = '';
    
    if (type === 'login') {
        loginForm.classList.remove('hidden');
        registerForm.classList.add('hidden');
        if(verifyForm) verifyForm.classList.add('hidden');
        tabs[0].classList.add('active');
        tabs[1].classList.remove('active');
    } else if (type === 'register') {
        registerForm.classList.remove('hidden');
        loginForm.classList.add('hidden');
        if(verifyForm) verifyForm.classList.add('hidden');
        tabs[1].classList.add('active');
        tabs[0].classList.remove('active');
    } else if (type === 'verify') {
        if(verifyForm) verifyForm.classList.remove('hidden');
        registerForm.classList.add('hidden');
        loginForm.classList.add('hidden');
    }
}`);

// 2. Modify Register Submit listener to transition to verify state instead of login state
content = content.replace(/toggleAuth\('login'\);/g, `if(res.url.includes('register')) { 
    document.getElementById('verify-email').value = document.getElementById('reg-email').value;
    toggleAuth('verify');
    document.getElementById('auth-message').innerHTML = '<span style="color:var(--success);">OTP sent to your email.</span>';
} else { toggleAuth('login'); }`);

// Wait, doing this by regex is hard. Let's just append the new logic to the end of the file.
let appendContent = `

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

// Also append Telegram verify button to profile modal
content = content.replace(
    /let profileHtml = `/, 
    `let profileHtml = \`
    <div style="text-align:center; margin-bottom: 15px;">
        \${user.telegramVerified 
            ? '<span class="badge" style="background:var(--success);">Telegram Linked ✓</span>' 
            : '<button class="btn btn-primary" onclick="initiateTelegramVerification()">Link Telegram Account</button>'}
    </div>
    `
);


fs.writeFileSync(scriptPath, content, 'utf8');
console.log("Appended UI logic");
