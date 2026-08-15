const fs = require('fs');
const path = require('path');

const scriptPath = path.join(__dirname, '..', 'public', 'script.js');
let content = fs.readFileSync(scriptPath, 'utf8');

// Find the index of "else if (type === 'verify')"
const verifyIndex = content.indexOf("else if (type === 'verify')");
// Find the index of "localStorage.setItem('currentUser', JSON.stringify(data.user));"
const currentUserIndex = content.indexOf("localStorage.setItem('currentUser', JSON.stringify(data.user));");

if (verifyIndex !== -1 && currentUserIndex !== -1) {
    const originalTextToReplace = content.substring(verifyIndex, currentUserIndex);
    
    const replacement = `else if (type === 'verify') {
        if(verifyForm) verifyForm.classList.remove('hidden');
        registerForm.classList.add('hidden');
        loginForm.classList.add('hidden');
    }
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('login-email').value;
    const password = document.getElementById('login-password').value;
    const msg = document.getElementById('auth-message');
    msg.innerText = 'Logging in...';
    msg.style.color = 'var(--text-secondary)';

    try {
        const res = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, deviceId: currentDeviceId }),
            credentials: 'include'
        });
        const data = await res.json();
        
        if (data.success) {
            `;
            
    content = content.replace(originalTextToReplace, replacement);
    fs.writeFileSync(scriptPath, content, 'utf8');
    console.log('Fixed toggleAuth and login form syntax');
} else {
    console.log('Could not find anchor points');
}
