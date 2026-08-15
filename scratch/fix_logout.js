const fs = require('fs');
const path = require('path');

const scriptPath = path.join(__dirname, '..', 'public', 'script.js');
let content = fs.readFileSync(scriptPath, 'utf8');

const oldLogout = `function logout() {
    token = null;
    currentUser = null;
    localStorage.removeItem('jwtToken');
    localStorage.removeItem('currentUser');
    showSection('auth-section');
}`;

const newLogout = `async function logout() {
    try {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    } catch(e) {}
    token = null;
    currentUser = null;
    localStorage.removeItem('jwtToken');
    localStorage.removeItem('currentUser');
    showSection('auth-section');
}`;

content = content.split(oldLogout).join(newLogout);
fs.writeFileSync(scriptPath, content, 'utf8');
console.log("Logout function patched successfully!");
