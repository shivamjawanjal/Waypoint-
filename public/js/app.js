/* ============================= AUTH STATE ============================= */
const AUTH_KEY = 'waypoint_auth_v1';
let authUser = null;
let authToken = null;
let allUsers = [];
let inviteCodeEnabled = false;
let needsSetup = false;
let currentAuthTab = 'signin'; // 'signin' | 'signup'

function loadAuth(){
  try{
    const raw = localStorage.getItem(AUTH_KEY);
    if(raw){
      const data = JSON.parse(raw);
      authToken = data.token;
      authUser = data.user;
    }
  }catch(e){}
}
function saveAuth(){
  localStorage.setItem(AUTH_KEY, JSON.stringify({ token: authToken, user: authUser }));
}
function clearAuth(){
  authToken = null;
  authUser = null;
  localStorage.removeItem(AUTH_KEY);
}
function isAdmin(){ return authUser && authUser.role === 'admin'; }
function authHeaders(){ return authToken ? { 'Authorization': 'Bearer ' + authToken, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' }; }

/* ============================= PREFS & CONSTANTS ============================= */
const PREFS_KEY = 'waypoint_prefs_v1';
const NODE_W = 210, NODE_H = 60, COL_W = 270, ROW_H = 78;
let prefs = loadPrefs();
let projects = [];
let currentView = 'empty';
let selectedNodeId = null;
let pan = {x: 40, y: 40};
let zoom = 1;
let saveTimer = null;
let taskFilter = 'all'; // 'all' | 'mine'

function loadPrefs(){
  try{
    const raw = localStorage.getItem(PREFS_KEY);
    if(raw) return JSON.parse(raw);
  }catch(e){}
  return { apiKeys:{ gemini:'', groq:'' }, lastProvider:'gemini', activeId:null };
}
function savePrefs(){ localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); }

function uid(prefix){ return prefix + '_' + Math.random().toString(36).slice(2,9); }

/* ---------- API helpers ---------- */
async function apiFetch(url, opts = {}){
  const headers = authHeaders();
  opts.headers = { ...headers, ...opts.headers };
  const r = await fetch(url, opts);
  if(r.status === 401){ clearAuth(); showAuthScreen(); throw new Error('Session expired'); }
  return r;
}
async function apiList(){
  const r = await apiFetch('/api/projects');
  if(!r.ok) throw new Error('Could not reach Waypoint server (' + r.status + ')');
  return r.json();
}
async function apiCreate(project){
  const r = await apiFetch('/api/projects', { method:'POST', body: JSON.stringify(project) });
  if(!r.ok) throw new Error('Could not save the new plan to MongoDB (' + r.status + ')');
  return r.json();
}
async function apiUpdate(id, project){
  const body = { name: project.name, title: project.title, rawText: project.rawText, nodes: project.nodes, description: project.description, objectives: project.objectives };
  const r = await apiFetch('/api/projects/' + id, { method:'PUT', body: JSON.stringify(body) });
  if(!r.ok) throw new Error('Save failed (' + r.status + ')');
  return r.json();
}
async function apiDelete(id){
  const r = await apiFetch('/api/projects/' + id, { method:'DELETE' });
  if(!r.ok) throw new Error('Delete failed (' + r.status + ')');
  return r.json();
}
async function apiLoadUsers(){
  const r = await apiFetch('/api/users');
  if(!r.ok) return [];
  return r.json();
}
async function apiCreateUser(data){
  const r = await apiFetch('/api/users', { method:'POST', body: JSON.stringify(data) });
  const json = await r.json();
  if(!r.ok) throw new Error(json.error || 'Failed to create user');
  return json;
}
async function apiDeleteUser(userId){
  const r = await apiFetch('/api/users/' + encodeURIComponent(userId), { method:'DELETE' });
  const json = await r.json();
  if(!r.ok) throw new Error(json.error || 'Failed to delete user');
  return json;
}

function queueSave(project){
  if(!isAdmin()) return;
  const el = document.getElementById('saveStatus');
  if(el) el.textContent = 'Saving...';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try{
      await apiUpdate(project._id, project);
      if(el) el.textContent = 'Saved to Atlas';
    }catch(e){
      if(el) el.textContent = 'Save failed';
      console.error(e);
    }
  }, 500);
}

/* ============================= PROJECT BUILD ============================= */
function buildProjectFromGemini(name, planText, gem){
  const nodes = gem.nodes.map(n => ({
    id: n.id || uid('n'),
    parentId: n.parentId || null,
    type: n.type || 'task',
    label: n.label || '(untitled)',
    status: n.doneHint ? 'done' : 'pending',
    checklist: (n.checklist||[]).map(c => ({ id: uid('c'), text: c, done: false })),
    notes: '',
    collapsed: false,
    assignedTo: null,
    completedBy: null
  }));
  return {
    name: name || gem.title || 'Untitled plan',
    title: gem.title || name || 'Untitled plan',
    provider: 'gemini',
    rawText: planText,
    nodes
  };
}

/* ============================= AUTH SCREEN ============================= */
function showAuthScreen(){
  document.getElementById('authScreen').classList.remove('hidden');
  document.getElementById('app').style.display = 'none';
  checkSetupNeeded();
}
function hideAuthScreen(){
  document.getElementById('authScreen').classList.add('hidden');
  document.getElementById('app').style.display = 'flex';
}

function setAuthTab(tab) {
  currentAuthTab = tab;
  const tabSignIn = document.getElementById('tabSignIn');
  const tabSignUp = document.getElementById('tabSignUp');
  const loginView = document.getElementById('loginView');
  const signupView = document.getElementById('signupView');
  const setupView = document.getElementById('setupView');

  if (tab === 'signin') {
    tabSignIn.classList.add('active');
    tabSignUp.classList.remove('active');
    loginView.style.display = 'block';
    signupView.style.display = 'none';
    setupView.style.display = 'none';
  } else {
    tabSignIn.classList.remove('active');
    tabSignUp.classList.add('active');
    loginView.style.display = 'none';
    signupView.style.display = 'block';
    setupView.style.display = 'none';
  }
}

document.getElementById('tabSignIn').onclick = () => setAuthTab('signin');
document.getElementById('tabSignUp').onclick = () => setAuthTab('signup');

async function checkSetupNeeded(){
  try{
    const r = await fetch('/api/auth/status');
    const data = await r.json();
    needsSetup = data.needsSetup;
    inviteCodeEnabled = data.inviteCodeEnabled;

    const authTabs = document.getElementById('authTabs');
    const setupView = document.getElementById('setupView');
    const loginView = document.getElementById('loginView');
    const signupView = document.getElementById('signupView');

    document.getElementById('setupLink').style.display = needsSetup ? 'block' : 'none';

    if(needsSetup){
      authTabs.style.display = 'none';
      loginView.style.display = 'none';
      signupView.style.display = 'none';
      setupView.style.display = 'block';
    } else {
      setupView.style.display = 'none';
      if(inviteCodeEnabled){
        authTabs.style.display = 'flex';
        setAuthTab(currentAuthTab);
      } else {
        authTabs.style.display = 'none';
        loginView.style.display = 'block';
        signupView.style.display = 'none';
      }
    }
  }catch(e){
    console.error('Error checking setup status:', e);
  }
}

document.getElementById('goSetup').onclick = () => {
  document.getElementById('loginView').style.display = 'none';
  document.getElementById('signupView').style.display = 'none';
  document.getElementById('setupView').style.display = 'block';
};
document.getElementById('goLogin').onclick = () => {
  document.getElementById('setupView').style.display = 'none';
  document.getElementById('signupView').style.display = 'none';
  document.getElementById('loginView').style.display = 'block';
};

document.getElementById('authBtn').onclick = async () => {
  const userId = document.getElementById('loginUserId').value.trim();
  const password = document.getElementById('loginPassword').value;
  const errEl = document.getElementById('loginErr');
  errEl.style.display = 'none';
  if(!userId || !password){ errEl.textContent='User ID and password required.'; errEl.style.display='block'; return; }
  const btn = document.getElementById('authBtn');
  btn.disabled = true; btn.textContent = 'Signing in...';
  try{
    const r = await fetch('/api/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ userId, password }) });
    const data = await r.json();
    if(!r.ok) throw new Error(data.error || 'Login failed');
    authToken = data.token; authUser = data.user; saveAuth();
    document.getElementById('loginUserId').value = '';
    document.getElementById('loginPassword').value = '';
    initApp();
  }catch(e){
    errEl.textContent = e.message; errEl.style.display = 'block';
  }finally{
    btn.disabled = false; btn.textContent = 'Sign in';
  }
};
document.getElementById('loginPassword').onkeydown = (e) => { if(e.key==='Enter') document.getElementById('authBtn').click(); };

document.getElementById('signupBtn').onclick = async () => {
  const userId = document.getElementById('signupUserId').value.trim();
  const name = document.getElementById('signupName').value.trim();
  const password = document.getElementById('signupPassword').value;
  const inviteCode = document.getElementById('signupInviteCode').value.trim();
  const errEl = document.getElementById('signupErr');
  errEl.style.display = 'none';

  if(!userId || !name || !password || !inviteCode){
    errEl.textContent='All fields required.';
    errEl.style.display='block';
    return;
  }
  if(password.length < 4){
    errEl.textContent='Password must be at least 4 characters.';
    errEl.style.display='block';
    return;
  }

  const btn = document.getElementById('signupBtn');
  btn.disabled = true;
  btn.textContent = 'Signing up...';

  try{
    const r = await fetch('/api/auth/signup', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ userId, name, password, inviteCode })
    });
    const data = await r.json();
    if(!r.ok) throw new Error(data.error || 'Signup failed');
    authToken = data.token;
    authUser = data.user;
    saveAuth();
    document.getElementById('signupUserId').value = '';
    document.getElementById('signupName').value = '';
    document.getElementById('signupPassword').value = '';
    document.getElementById('signupInviteCode').value = '';
    initApp();
  }catch(e){
    errEl.textContent = e.message;
    errEl.style.display = 'block';
  }finally{
    btn.disabled = false;
    btn.textContent = 'Sign up';
  }
};
document.getElementById('signupInviteCode').onkeydown = (e) => { if(e.key==='Enter') document.getElementById('signupBtn').click(); };

document.getElementById('setupBtn').onclick = async () => {
  const userId = document.getElementById('setupUserId').value.trim();
  const name = document.getElementById('setupName').value.trim();
  const password = document.getElementById('setupPassword').value;
  const errEl = document.getElementById('setupErr');
  errEl.style.display = 'none';
  if(!userId || !name || !password){ errEl.textContent='All fields required.'; errEl.style.display='block'; return; }
  if(password.length < 4){ errEl.textContent='Password must be at least 4 characters.'; errEl.style.display='block'; return; }
  const btn = document.getElementById('setupBtn');
  btn.disabled = true; btn.textContent = 'Creating...';
  try{
    const r = await fetch('/api/auth/setup', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ userId, name, password }) });
    const data = await r.json();
    if(!r.ok) throw new Error(data.error || 'Setup failed');
    authToken = data.token; authUser = data.user; saveAuth();
    initApp();
  }catch(e){
    errEl.textContent = e.message; errEl.style.display = 'block';
  }finally{
    btn.disabled = false; btn.textContent = 'Create admin account';
  }
};

document.getElementById('logoutBtn').onclick = () => {
  clearAuth();
  showAuthScreen();
};

/* ============================= USER MANAGEMENT ============================= */
document.getElementById('manageUsersBtn').onclick = async () => {
  allUsers = await apiLoadUsers();
  renderUserList();
  document.getElementById('userModal').classList.add('open');
};
document.getElementById('closeUserModal').onclick = () => {
  document.getElementById('userModal').classList.remove('open');
};

function renderUserList(){
  const list = document.getElementById('userList');
  list.innerHTML = '';
  allUsers.forEach(u => {
    const row = document.createElement('div');
    row.className = 'user-row';
    row.innerHTML = `
      <span class="u-id">@${escapeHtml(u.userId)}</span>
      <span class="u-name">${escapeHtml(u.name)}</span>
      <span class="role-badge ${u.role}">${u.role}</span>
      <button class="u-del" title="Delete user">✕</button>
    `;
    row.querySelector('.u-del').onclick = async () => {
      if(!confirm('Delete user "' + u.userId + '"?')) return;
      try{
        await apiDeleteUser(u.userId);
        allUsers = allUsers.filter(x => x.userId !== u.userId);
        renderUserList();
      }catch(e){ alert(e.message); }
    };
    list.appendChild(row);
  });
}

document.getElementById('nuAddBtn').onclick = async () => {
  const userId = document.getElementById('nuUserId').value.trim();
  const name = document.getElementById('nuName').value.trim();
  const password = document.getElementById('nuPassword').value;
  const role = document.getElementById('nuRole').value;
  const errEl = document.getElementById('nuErr');
  errEl.style.display = 'none';
  if(!userId || !name || !password){ errEl.textContent='All fields required.'; errEl.style.display='block'; return; }
  if(password.length < 4){ errEl.textContent='Password must be at least 4 characters.'; errEl.style.display='block'; return; }
  try{
    await apiCreateUser({ userId, name, role, password });
    document.getElementById('nuUserId').value = '';
    document.getElementById('nuName').value = '';
    document.getElementById('nuPassword').value = '';
    document.getElementById('nuRole').value = 'user';
    allUsers = await apiLoadUsers();
    renderUserList();
  }catch(e){ errEl.textContent = e.message; errEl.style.display = 'block'; }
};

/* ============================= ADD NODE MODAL ============================= */
let addNodeParentNode = null;

function openAddNodeModal(parent = null) {
  addNodeParentNode = parent;
  document.getElementById('anModalTitle').textContent = parent ? `Add Child Node under "${parent.label}"` : 'Add Top-Level Phase Node';
  document.getElementById('anLabel').value = '';
  document.getElementById('anUseAI').checked = false;
  document.getElementById('anDescription').value = '';
  document.getElementById('anAISubSection').style.display = 'none';
  document.getElementById('anErr').style.display = 'none';
  
  // Setup provider keys
  const provider = prefs.lastProvider || 'gemini';
  document.getElementById('anProvider').value = provider;
  updateAddNodeProviderFields();
  
  document.getElementById('addNodeModal').classList.add('open');
}

function closeAddNodeModal() {
  addNodeParentNode = null;
  document.getElementById('addNodeModal').classList.remove('open');
}

function updateAddNodeProviderFields() {
  const providerEl = document.getElementById('anProvider');
  if(!providerEl) return;
  const provider = providerEl.value;
  const apiKeyEl = document.getElementById('anApiKey');
  if(apiKeyEl) apiKeyEl.value = prefs.apiKeys[provider] || '';
  const labelEl = document.getElementById('anApiKeyLabel');
  const hintEl = document.getElementById('anProviderHint');
  if (provider === 'groq') {
    if(labelEl) labelEl.textContent = 'Groq API key';
    if(apiKeyEl) apiKeyEl.placeholder = 'gsk_...';
    if(hintEl) hintEl.textContent = 'Free key: console.groq.com/keys';
  } else {
    if(labelEl) labelEl.textContent = 'Gemini API key';
    if(apiKeyEl) apiKeyEl.placeholder = 'AIza...';
    if(hintEl) hintEl.textContent = 'Free key: aistudio.google.com/apikey';
  }
}

const anProviderEl = document.getElementById('anProvider');
if (anProviderEl) anProviderEl.onchange = updateAddNodeProviderFields;

const anUseAIEl = document.getElementById('anUseAI');
if (anUseAIEl) {
  anUseAIEl.onchange = (e) => {
    const section = document.getElementById('anAISubSection');
    if (section) section.style.display = e.target.checked ? 'block' : 'none';
  };
}

document.getElementById('closeAddNodeModal').onclick = closeAddNodeModal;

document.getElementById('anAddBtn').onclick = async () => {
  const label = document.getElementById('anLabel').value.trim();
  const errEl = document.getElementById('anErr');
  if(errEl) errEl.style.display = 'none';

  if (!label) {
    if(errEl){ errEl.textContent = 'Node label is required.'; errEl.style.display = 'block'; }
    return;
  }

  const project = activeProject();
  if (!project) return;

  // Read agent skill assignment from the dropdown
  const skillSelect = document.getElementById('anAgentSkill');
  const skillVal = skillSelect ? skillSelect.value : 'none'; // e.g. 'none', 'primary', 'subagent:coder'
  let agentMode = 'none', agentSkill = null;
  if (skillVal === 'primary') {
    agentMode = 'primary';
  } else if (skillVal && skillVal.startsWith('subagent:')) {
    agentMode = 'subagent';
    agentSkill = skillVal.replace('subagent:', '');
  }

  const type = addNodeParentNode
    ? (addNodeParentNode.type === 'phase' ? 'milestone' : 'task')
    : 'phase';

  const newNode = {
    id: uid('n'),
    parentId: addNodeParentNode ? addNodeParentNode.id : null,
    type,
    label,
    status: 'pending',
    checklist: [],
    notes: '',
    collapsed: false,
    assignedTo: null,
    completedBy: null,
    agentAssignment: {
      mode: agentMode,
      skillName: agentSkill,
      agentStatus: 'idle'
    }
  };

  project.nodes.push(newNode);

  // If assigned to a subagent, also sync to server
  if (agentMode !== 'none') {
    apiFetch('/api/agents/assign', {
      method: 'POST',
      body: JSON.stringify({ projectId: project._id, nodeId: newNode.id, mode: agentMode, skillName: agentSkill })
    }).catch(() => {});
  }

  queueSave(project);
  renderCanvas();
  renderSidebar();
  if (selectedNodeId === addNodeParentNode?.id) renderDetail();
  closeAddNodeModal();
};
/* ============================= VIEW SWITCHING ============================= */
function showView(v){
  currentView = v;
  document.getElementById('emptyState').style.display = v==='empty' ? 'flex':'none';
  document.getElementById('newPlanView').style.display = v==='newplan' ? 'flex':'none';
  document.getElementById('canvasView').style.display = v==='canvas' ? 'flex':'none';
}
let newPlanMode = 'intake'; // 'intake' | 'raw'

function openNewPlanView(){
  document.getElementById('planName').value = '';
  if (document.getElementById('planText')) document.getElementById('planText').value = '';
  if (document.getElementById('intakeGoals')) document.getElementById('intakeGoals').value = '';
  if (document.getElementById('intakeAudience')) document.getElementById('intakeAudience').value = '';
  if (document.getElementById('intakeTechStack')) document.getElementById('intakeTechStack').value = '';
  if (document.getElementById('intakeFeatures')) document.getElementById('intakeFeatures').value = '';
  if (document.getElementById('intakeIntegrations')) document.getElementById('intakeIntegrations').value = '';
  if (document.getElementById('intakeConstraints')) document.getElementById('intakeConstraints').value = '';
  const errEl = document.getElementById('errBox');
  if(errEl) errEl.style.display='none';
  switchNewPlanTab('intake');
  showView('newplan');
}

function switchNewPlanTab(mode) {
  newPlanMode = mode;
  const tabIntake = document.getElementById('tabIntakeMode');
  const tabRaw = document.getElementById('tabRawMode');
  const formIntake = document.getElementById('guidedIntakeForm');
  const formRaw = document.getElementById('rawPlanForm');

  if (tabIntake && tabRaw) {
    tabIntake.className = mode === 'intake' ? 'auth-tab active' : 'auth-tab';
    tabRaw.className = mode === 'raw' ? 'auth-tab active' : 'auth-tab';
  }
  if (formIntake && formRaw) {
    formIntake.style.display = mode === 'intake' ? 'block' : 'none';
    formRaw.style.display = mode === 'raw' ? 'block' : 'none';
  }
}

const tabIntakeEl = document.getElementById('tabIntakeMode');
if (tabIntakeEl) tabIntakeEl.onclick = () => switchNewPlanTab('intake');
const tabRawEl = document.getElementById('tabRawMode');
if (tabRawEl) tabRawEl.onclick = () => switchNewPlanTab('raw');

document.getElementById('newPlanBtn').onclick = openNewPlanView;
document.getElementById('cancelNewPlan').onclick = () => {
  showView(prefs.activeId ? 'canvas' : 'empty');
};

document.getElementById('generateBtn').onclick = async () => {
  const name = document.getElementById('planName').value.trim() || 'New OpenCode Project';
  const errBox = document.getElementById('errBox');
  if(errBox) errBox.style.display='none';

  let createPayload = {};
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  if (newPlanMode === 'intake') {
    const goals = document.getElementById('intakeGoals').value.trim();
    const audience = document.getElementById('intakeAudience').value.trim();
    const techStack = document.getElementById('intakeTechStack').value.trim();
    const featuresRaw = document.getElementById('intakeFeatures').value.trim();
    const integrations = document.getElementById('intakeIntegrations').value.trim();
    const constraints = document.getElementById('intakeConstraints').value.trim();

    if (!goals && !featuresRaw) {
      if(errBox){ errBox.textContent = 'Please provide core goals or key features.'; errBox.style.display = 'block'; }
      return;
    }

    const features = featuresRaw ? featuresRaw.split(/,|\n/).map(f => f.trim()).filter(Boolean) : ['Core system implementation'];

    createPayload = {
      name: slug,
      title: name,
      description: goals,
      intake: {
        goals,
        targetAudience: audience,
        techStack,
        features,
        integrations,
        constraints
      }
    };
  } else {
    const planText = document.getElementById('planText').value.trim();
    if(!planText){
      if(errBox){ errBox.textContent = 'Paste the plan text first.'; errBox.style.display = 'block'; }
      return;
    }
    createPayload = { name: slug, title: name, rawText: planText };
  }

  const btn = document.getElementById('generateBtn');
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>Structuring & Kickoff...';
  try{
    const created = await apiCreate(createPayload);

    // Re-fetch project to load structured nodes parsed by server
    const r = await apiFetch('/api/projects/' + created._id);
    const updatedProj = await r.json();

    const idx = projects.findIndex(p => p._id === updatedProj._id);
    if(idx !== -1) projects[idx] = updatedProj;
    else projects.unshift(updatedProj);

    prefs.activeId = updatedProj._id;
    savePrefs();
    renderSidebar();
    renderCanvas();
    showView('canvas');
  }catch(e){
    if(errBox){ errBox.textContent = e.message; errBox.style.display = 'block'; }
  }finally{
    btn.disabled = false;
    btn.textContent = 'Structure & Kickoff Project';
  }
};

/* ============================= SIDEBAR ============================= */
function progressOf(project){
  const leafNodes = project.nodes.filter(n => !project.nodes.some(m => m.parentId===n.id));
  if(leafNodes.length===0) return 0;
  const done = leafNodes.filter(n=>n.status==='done').length;
  return Math.round(100*done/leafNodes.length);
}

function renderSidebar(){
  const list = document.getElementById('projectList');
  list.innerHTML = '';
  const sorted = [...projects].sort((a,b)=> new Date(b.createdAt) - new Date(a.createdAt));
  sorted.forEach(p => {
    const el = document.createElement('div');
    el.className = 'project-item' + (p._id===prefs.activeId && currentView==='canvas' ? ' active':'');
    const pct = progressOf(p);
    el.innerHTML = `
      ${isAdmin() ? '<button class="p-del" title="Delete plan">&#10005;</button>' : ''}
      <div class="p-name">${escapeHtml(p.name)}</div>
      <div class="p-meta">${p.nodes.length} nodes · ${pct}% done</div>
      <div class="p-bar"><div class="p-bar-fill" style="width:${pct}%"></div></div>
    `;
    el.onclick = (e) => {
      if(e.target.classList.contains('p-del')) return;
      prefs.activeId = p._id; savePrefs();
      pan = {x:40,y:40}; zoom=1; selectedNodeId=null;
      renderSidebar(); renderCanvas(); showView('canvas');
    };
    const delBtn = el.querySelector('.p-del');
    if(delBtn){
      delBtn.onclick = async (e) => {
        e.stopPropagation();
        if(confirm('Delete "'+p.name+'"? This cannot be undone.')){
          try{ await apiDelete(p._id); }catch(err){ alert(err.message); return; }
          projects = projects.filter(x=>x._id!==p._id);
          if(prefs.activeId===p._id) prefs.activeId = null;
          savePrefs(); renderSidebar();
          showView(prefs.activeId ? 'canvas' : 'empty');
        }
      };
    }
    list.appendChild(el);
  });
}

function escapeHtml(s){ return (s||'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

/* ============================= LAYOUT + RENDER CANVAS ============================= */

function activeProject(){ return projects.find(p => p._id === prefs.activeId); }

function isNodeVisible(node){
  if(taskFilter === 'all') return true;
  return node.assignedTo === authUser?.userId;
}

function computeLayout(project){
  const nodes = project.nodes;
  const byId = {}; nodes.forEach(n => byId[n.id]=n);
  const children = {}; nodes.forEach(n => { children[n.parentId] = children[n.parentId]||[]; if(n.parentId) children[n.parentId].push(n); });
  const roots = nodes.filter(n => !n.parentId || !byId[n.parentId]);
  const pos = {};
  let cursor = 0;

  function visibleChildren(n){
    if(n.collapsed) return [];
    return (children[n.id]||[]).filter(k => isNodeVisible(k));
  }

  function assign(n, depth){
    if(!isNodeVisible(n)){ return; }
    const kids = visibleChildren(n);
    if(kids.length===0){
      pos[n.id] = { x: depth*COL_W, y: cursor*ROW_H, depth };
      cursor += 1;
    } else {
      const startCursor = cursor;
      kids.forEach(k => assign(k, depth+1));
      if(!pos[kids[0]?.id]) return;
      const first = pos[kids[0].id].y;
      const last = pos[kids[kids.length-1].id].y;
      pos[n.id] = { x: depth*COL_W, y: (first+last)/2, depth };
    }
  }
  roots.forEach(r => assign(r, 0));
  return { pos, children, roots };
}

function renderCanvas(){
  const project = activeProject();
  if(!project) return;
  document.getElementById('planTitleLabel').textContent = project.title;
  const pct = progressOf(project);
  document.getElementById('progressFill').style.width = pct+'%';
  document.getElementById('progressLabel').textContent = pct+'% complete';

  const { pos, children } = computeLayout(project);
  const inner = document.getElementById('canvasInner');
  const svg = document.getElementById('edgeLayer');
  inner.querySelectorAll('.node').forEach(e=>e.remove());

  let maxX=0, maxY=0;
  Object.values(pos).forEach(p=>{ maxX=Math.max(maxX,p.x+NODE_W); maxY=Math.max(maxY,p.y+NODE_H); });
  svg.setAttribute('width', maxX+80);
  svg.setAttribute('height', maxY+80);
  inner.style.width = (maxX+80)+'px';
  inner.style.height = (maxY+80)+'px';

  let edgesHtml = '';
  project.nodes.forEach(n => {
    if(n.parentId && pos[n.parentId] && pos[n.id]){
      const p = pos[n.parentId], c = pos[n.id];
      const x1 = p.x+NODE_W, y1 = p.y+NODE_H/2;
      const x2 = c.x, y2 = c.y+NODE_H/2;
      const cx1 = x1 + Math.max(40, (x2 - x1) / 2);
      const cx2 = x2 - Math.max(40, (x2 - x1) / 2);
      edgesHtml += `<path d="M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}" stroke="var(--trace-dim)" stroke-width="1.5" fill="none"/>`;
      edgesHtml += `<circle cx="${x1}" cy="${y1}" r="3" fill="var(--trace)"/>`;
      edgesHtml += `<circle cx="${x2}" cy="${y2}" r="3" fill="var(--trace)"/>`;
    }
  });
  svg.innerHTML = edgesHtml;

  project.nodes.forEach(n => {
    if(!isNodeVisible(n)) return;
    const p = pos[n.id];
    if(!p) return;
    const div = document.createElement('div');
    div.className = 'node status-'+n.status + (n.id===selectedNodeId ? ' selected':'');
    div.style.left = p.x+'px';
    div.style.top = p.y+'px';
    const chkTotal = n.checklist.length;
    const chkDone = n.checklist.filter(c=>c.done).length;
    let footerHtml = `<span class="n-chk">${chkTotal ? chkDone+'/'+chkTotal+' steps' : ''}</span>`;
    let extraHtml = '';
    if(n.assignedTo) extraHtml += `<div class="n-assign">@${escapeHtml(n.assignedTo)}</div>`;
    if(n.completedBy) extraHtml += `<div class="n-completed-by">&#10003; by @${escapeHtml(n.completedBy)}</div>`;
    div.innerHTML = `
      <div class="n-type">${n.type}</div>
      <div class="n-label">${escapeHtml(n.label)}</div>
      ${extraHtml}
      <div class="n-foot">${footerHtml}</div>
    `;
    div.onclick = (e) => { e.stopPropagation(); selectNode(n.id); };
    const kids = children[n.id]||[];
    if(kids.length){
      const t = document.createElement('div');
      t.className = 'n-toggle';
      t.textContent = n.collapsed ? '+' : '\u2013';
      t.onclick = (e) => { e.stopPropagation(); n.collapsed = !n.collapsed; queueSave(project); renderCanvas(); };
      div.appendChild(t);
    }
    inner.appendChild(div);
  });

  applyTransform();
}

function applyTransform(){
  document.getElementById('canvasInner').style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
}

/* pan + zoom */
const scrollEl = document.getElementById('canvasScroll');
let dragging = false, dragStart = {x:0,y:0}, panStart = {x:0,y:0};
scrollEl.addEventListener('mousedown', (e) => {
  if(e.target.closest('.node')) return;
  dragging = true; scrollEl.classList.add('grabbing');
  dragStart = {x:e.clientX, y:e.clientY}; panStart = {...pan};
});
window.addEventListener('mousemove', (e) => {
  if(!dragging) return;
  pan.x = panStart.x + (e.clientX - dragStart.x);
  pan.y = panStart.y + (e.clientY - dragStart.y);
  applyTransform();
});
window.addEventListener('mouseup', () => { dragging=false; scrollEl.classList.remove('grabbing'); });
scrollEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  const delta = -e.deltaY * 0.001;
  zoom = Math.min(1.6, Math.max(0.4, zoom + delta));
  applyTransform();
}, { passive:false });

document.getElementById('resetViewBtn').onclick = () => { pan={x:40,y:40}; zoom=1; applyTransform(); };

document.getElementById('exportBtn').onclick = () => {
  const project = activeProject(); if(!project) return;
  const blob = new Blob([JSON.stringify(project, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = project.name.replace(/[^a-z0-9]/gi,'_') + '.json';
  a.click();
};

document.getElementById('addRootBtn').onclick = () => {
  const project = activeProject(); if(!project) return;
  openAddNodeModal(null);
};

/* ============================= TASK FILTER ============================= */
document.getElementById('filterAll').onclick = () => { taskFilter='all'; updateFilterBtns(); renderCanvas(); };
document.getElementById('filterMine').onclick = () => { taskFilter='mine'; updateFilterBtns(); renderCanvas(); };
function updateFilterBtns(){
  document.getElementById('filterAll').className = taskFilter==='all' ? 'active' : '';
  document.getElementById('filterMine').className = taskFilter==='mine' ? 'active' : '';
}

/* ============================= DETAIL PANEL ============================= */
function breadcrumb(project, node){
  const byId = {}; project.nodes.forEach(n=>byId[n.id]=n);
  const chain = [];
  let cur = node;
  while(cur){ chain.unshift(cur.label); cur = cur.parentId ? byId[cur.parentId] : null; }
  return chain.join(' / ');
}

function selectNode(id){
  selectedNodeId = id;
  renderCanvas();
  renderDetail();
  document.getElementById('detailPanel').classList.add('open');
}

function closeDetail(){
  selectedNodeId = null;
  document.getElementById('detailPanel').classList.remove('open');
  renderCanvas();
}

function renderDetail(){
  const project = activeProject();
  const node = project.nodes.find(n=>n.id===selectedNodeId);
  const inner = document.getElementById('detailInner');
  if(!node){ inner.innerHTML=''; return; }

  const canEdit = isAdmin();

  let assignHtml = '';
  if(canEdit){
    const options = allUsers.map(u => `<option value="${escapeHtml(u.userId)}" ${node.assignedTo===u.userId?'selected':''}>@${escapeHtml(u.userId)} — ${escapeHtml(u.name)}</option>`).join('');
    assignHtml = `
      <div class="d-section-title">Assigned to</div>
      <div class="assign-section">
        <select id="dAssign">
          <option value="" ${!node.assignedTo?'selected':''}>Unassigned</option>
          ${options}
        </select>
      </div>
    `;
  } else if(node.assignedTo){
    assignHtml = `<div class="d-section-title">Assigned to</div><div style="font-size:12px;color:var(--trace);font-family:'JetBrains Mono',monospace;">@${escapeHtml(node.assignedTo)}</div>`;
  }

  let completedByHtml = '';
  if(node.completedBy){
    completedByHtml = `<div class="completed-by-label">&#10003; Completed by @${escapeHtml(node.completedBy)}</div>`;
  }

  inner.innerHTML = `
    <button id="closeDetail">&times;</button>
    <div class="d-breadcrumb">${escapeHtml(breadcrumb(project,node))}</div>
    <input class="d-label-input" id="dLabel" value="${escapeHtml(node.label)}" ${canEdit?'':'readonly'}>
    <div class="d-type-badge">
      ${canEdit ? `
        <select id="dType" class="mono" style="background:var(--bg-panel); color:var(--text-dim); border:1px solid var(--border); border-radius:3px; padding:2px 6px; font-size:10px;">
          ${['phase','milestone','file','task'].map(t=>`<option value="${t}" ${t===node.type?'selected':''}>${t}</option>`).join('')}
        </select>
      ` : `<span>${node.type}</span>`}
    </div>

    <div class="status-row">
      <div class="status-btn pending ${node.status==='pending'?'active':''}" data-s="pending">Pending</div>
      <div class="status-btn progress ${node.status==='progress'?'active':''}" data-s="progress">In progress</div>
      <div class="status-btn done ${node.status==='done'?'active':''}" data-s="done">Done</div>
    </div>

    ${assignHtml}
    ${completedByHtml}

    <div class="d-section-title">Checklist — small steps to not forget</div>
    <div id="chkList"></div>
    ${canEdit ? `
      <div class="add-row">
        <input type="text" id="newChk" placeholder="Add a step...">
        <button id="addChkBtn">Add</button>
      </div>
    ` : ''}

    <div class="d-section-title">Notes</div>
    <textarea class="notes" id="dNotes" placeholder="Anything about this node worth remembering..." ${canEdit?'':'readonly'}>${escapeHtml(node.notes||'')}</textarea>

    ${canEdit ? `
      <button class="child-btn" id="addChildBtn">+ Add child node</button>
      <button class="danger-btn" id="delNodeBtn">Delete this node</button>
    ` : ''}
  `;

  document.getElementById('closeDetail').onclick = closeDetail;

  if(canEdit){
    document.getElementById('dLabel').onchange = (e) => { node.label = e.target.value.trim() || node.label; queueSave(project); renderCanvas(); renderDetail(); };
    document.getElementById('dType').onchange = (e) => { node.type = e.target.value; queueSave(project); renderCanvas(); };
  }

  inner.querySelectorAll('.status-btn').forEach(b => {
    b.onclick = () => {
      const newStatus = b.dataset.s;
      node.status = newStatus;
      if(newStatus === 'done'){
        node.completedBy = authUser?.userId || null;
      } else {
        node.completedBy = null;
      }
      queueSave(project); renderCanvas(); renderSidebar(); renderDetail();
    };
  });

  const assignSelect = document.getElementById('dAssign');
  if(assignSelect){
    assignSelect.onchange = (e) => { node.assignedTo = e.target.value || null; queueSave(project); renderCanvas(); renderDetail(); };
  }

  const chkList = document.getElementById('chkList');
  node.checklist.forEach(c => {
    const row = document.createElement('div');
    row.className = 'chk-item' + (c.done?' checked':'');
    row.innerHTML = `<input type="checkbox" ${c.done?'checked':''}> <span>${escapeHtml(c.text)}</span> ${canEdit?'<button class="chk-del">&#10005;</button>':''}`;
    row.querySelector('input').onchange = (e) => { c.done = e.target.checked; queueSave(project); renderCanvas(); renderDetail(); };
    const delBtn = row.querySelector('.chk-del');
    if(delBtn){
      delBtn.onclick = () => { node.checklist = node.checklist.filter(x=>x.id!==c.id); queueSave(project); renderCanvas(); renderDetail(); };
    }
    chkList.appendChild(row);
  });

  if(canEdit){
    document.getElementById('addChkBtn').onclick = () => {
      const inp = document.getElementById('newChk');
      const val = inp.value.trim();
      if(!val) return;
      node.checklist.push({ id: uid('c'), text: val, done:false });
      inp.value='';
      queueSave(project); renderCanvas(); renderDetail();
    };
    document.getElementById('newChk').onkeydown = (e) => { if(e.key==='Enter') document.getElementById('addChkBtn').click(); };
  }

  document.getElementById('dNotes').onchange = (e) => { node.notes = e.target.value; queueSave(project); };

  if(canEdit){
    document.getElementById('addChildBtn').onclick = () => {
      const project = activeProject(); if(!project) return;
      const node = project.nodes.find(n=>n.id===selectedNodeId);
      if(node) openAddNodeModal(node);
    };

    document.getElementById('delNodeBtn').onclick = () => {
      if(!confirm('Delete "'+node.label+'" and all its children?')) return;
      const toDelete = new Set([node.id]);
      let changed = true;
      while(changed){
        changed = false;
        project.nodes.forEach(n => { if(n.parentId && toDelete.has(n.parentId) && !toDelete.has(n.id)){ toDelete.add(n.id); changed=true; } });
      }
      project.nodes = project.nodes.filter(n => !toDelete.has(n.id));
      closeDetail();
      queueSave(project); renderCanvas(); renderSidebar();
    };
  }
}

/* ============================= AGENT ORCHESTRATION PLATFORM ============================= */

let activeEventSource = null;

async function runAgent() {
  const project = activeProject();
  if (!project) return alert('No active project');

  const btn = document.getElementById('runAgentBtn');
  btn.disabled = true;
  btn.textContent = '⏳ Running...';

  // Open the activity log drawer
  const drawer = document.getElementById('agentStreamDrawer');
  if (drawer) drawer.style.display = 'flex';

  const logBox = document.getElementById('agentStreamLogs');
  if (logBox) {
    logBox.innerHTML = '<div class="log-entry system">Initiating Supervisor Agent Run...</div>';
  }

  try {
    const r = await apiFetch('/api/agents/run', {
      method: 'POST',
      body: JSON.stringify({ projectId: project._id })
    });
    const json = await r.json();

    if (!r.ok) throw new Error(json.error || 'Failed to start agent');

    // Subscribe to SSE live log
    subscribeAgentStream(json.runId);

  } catch (e) {
    alert('Agent Run error: ' + e.message);
    btn.disabled = false;
    btn.textContent = '▶ Run Agent';
  }
}

function subscribeAgentStream(runId) {
  if (activeEventSource) activeEventSource.close();

  const url = `/api/agents/runs/${runId}/stream?token=${encodeURIComponent(authToken)}`;
  activeEventSource = new EventSource(url);

  const logBox = document.getElementById('agentStreamLogs');
  const btn = document.getElementById('runAgentBtn');

  activeEventSource.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      if (!logBox) return;

      if (data.type === 'step') {
        const step = data.step;
        const div = document.createElement('div');
        div.className = `log-entry ${step.agentType === 'supervisor' ? 'supervisor' : 'worker'}`;
        div.innerHTML = `<strong>[${(step.agentType || 'agent').toUpperCase()}]</strong> ${escapeHtml(step.input?.nodeLabel || step.input?.action || 'Processing step...')}`;
        logBox.appendChild(div);
        logBox.scrollTop = logBox.scrollHeight;
      } else if (data.type === 'complete') {
        const div = document.createElement('div');
        div.className = 'log-entry system';
        div.innerHTML = '✔ <strong>Agent Orchestration Complete!</strong> Reloading project...';
        logBox.appendChild(div);

        btn.disabled = false;
        btn.textContent = '▶ Run Agent';
        activeEventSource.close();

        // Reload active project to reflect new nodes, status, and notes
        apiList().then(list => {
          projects = list;
          renderCanvas();
          if (selectedNodeId) renderDetail();
        });
      } else if (data.type === 'error') {
        const div = document.createElement('div');
        div.className = 'log-entry error';
        div.innerHTML = `✘ <strong>Error:</strong> ${escapeHtml(data.message)}`;
        logBox.appendChild(div);

        btn.disabled = false;
        btn.textContent = '▶ Run Agent';
        activeEventSource.close();
      }
    } catch (e) {}
  };

  activeEventSource.onerror = () => {
    btn.disabled = false;
    btn.textContent = '▶ Run Agent';
    if (activeEventSource) activeEventSource.close();
  };
}

async function assignNodeAgent(nodeId, mode, skillName) {
  const project = activeProject();
  if (!project) return;

  try {
    const r = await apiFetch('/api/agents/assign', {
      method: 'POST',
      body: JSON.stringify({ projectId: project._id, nodeId, mode, skillName })
    });
    if (!r.ok) throw new Error('Failed to assign agent');

    // Update local state
    const node = project.nodes.find(n => n.id === nodeId);
    if (node) {
      node.agentAssignment = { mode, skillName, agentStatus: 'idle' };
    }
    renderCanvas();
    renderDetail();
  } catch (e) {
    alert('Assignment error: ' + e.message);
  }
}

// ── SKILL REGISTRY MODAL ───────────────────────────────────────────────────

async function openSkillRegistryModal() {
  const modal = document.getElementById('skillModal');
  const list = document.getElementById('skillList');
  if (!modal || !list) return;

  modal.classList.add('open');
  list.innerHTML = '<div style="color:var(--text-faint);">Loading skills...</div>';

  try {
    const r = await apiFetch('/api/skills');
    const skills = await r.json();

    list.innerHTML = skills.map(s => `
      <div class="skill-card">
        <div class="skill-card-header">
          <span class="skill-title">${escapeHtml(s.displayName || s.name)} <code>v${s.version || '1.0.0'}</code></span>
          <span class="role-chip ${s.agentRole}">${s.agentRole || 'subagent'}</span>
        </div>
        <div style="font-size:11.5px; color:var(--text-dim);">${escapeHtml(s.description || 'No description.')}</div>
        <div style="margin-top:6px; font-size:10px; font-family:'JetBrains Mono',monospace; color:var(--text-faint);">
          Tags: ${(s.tags || []).map(t => `#${t}`).join(' ')}
        </div>
      </div>
    `).join('');
  } catch (e) {
    list.innerHTML = `<div style="color:var(--danger);">Error loading skills: ${escapeHtml(e.message)}</div>`;
  }
}

// ── OKF KNOWLEDGE BROWSER MODAL ───────────────────────────────────────────

async function openOkfModal(filterType = '') {
  const modal = document.getElementById('okfModal');
  const list = document.getElementById('okfList');
  if (!modal || !list) return;

  modal.classList.add('open');
  list.innerHTML = '<div style="color:var(--text-faint);">Loading OKF knowledge base...</div>';

  try {
    const url = filterType ? `/api/okf?type=${filterType}` : '/api/okf';
    const r = await apiFetch(url);
    const docs = await r.json();

    list.innerHTML = docs.map(d => `
      <div class="okf-card">
        <div class="okf-card-header">
          <span class="okf-title">[${(d.type || 'concept').toUpperCase()}] ${escapeHtml(d.title)}</span>
          <span class="okf-chip" style="background:${d.status==='verified'?'rgba(16,185,129,0.2)':'rgba(245,158,11,0.2)'}; color:${d.status==='verified'?'#6ee7b7':'#fcd34d'};">
            ${d.status || 'draft'} ${d.verified ? '✔' : ''}
          </span>
        </div>
        <div style="font-size:11.5px; color:var(--text-dim); line-height:1.4; max-height:80px; overflow:hidden;">
          ${escapeHtml((d.content || '').substring(0, 180))}...
        </div>
      </div>
    `).join('');
  } catch (e) {
    list.innerHTML = `<div style="color:var(--danger);">Error loading OKF docs: ${escapeHtml(e.message)}</div>`;
  }
}

/* Event listeners for Agent Platform UI */
document.addEventListener('DOMContentLoaded', () => {
  const runBtn = document.getElementById('runAgentBtn');
  if (runBtn) runBtn.onclick = runAgent;

  const toggleStreamBtn = document.getElementById('toggleStreamBtn');
  if (toggleStreamBtn) {
    toggleStreamBtn.onclick = () => {
      const drawer = document.getElementById('agentStreamDrawer');
      if (drawer) drawer.style.display = drawer.style.display === 'none' ? 'flex' : 'none';
    };
  }

  const closeDrawerBtn = document.getElementById('closeDrawerBtn');
  if (closeDrawerBtn) {
    closeDrawerBtn.onclick = () => {
      const drawer = document.getElementById('agentStreamDrawer');
      if (drawer) drawer.style.display = 'none';
    };
  }

  const openSkillBtn = document.getElementById('openSkillRegistryBtn');
  if (openSkillBtn) openSkillBtn.onclick = openSkillRegistryModal;

  const closeSkillBtn = document.getElementById('closeSkillModal');
  if (closeSkillBtn) closeSkillBtn.onclick = () => document.getElementById('skillModal').classList.remove('open');

  const openOkfBtn = document.getElementById('openOkfBrowserBtn');
  if (openOkfBtn) openOkfBtn.onclick = () => openOkfModal('');

  const closeOkfBtn = document.getElementById('closeOkfModal');
  if (closeOkfBtn) closeOkfBtn.onclick = () => document.getElementById('okfModal').classList.remove('open');

  document.querySelectorAll('.okf-tab').forEach(btn => {
    btn.onclick = (e) => {
      document.querySelectorAll('.okf-tab').forEach(b => b.classList.remove('active'));
      e.target.classList.add('active');
      openOkfModal(e.target.dataset.type || '');
    };
  });
});

/* ============================= INIT ============================= */
async function initApp(){
  try{
    projects = await apiList();
    if(isAdmin()) allUsers = await apiLoadUsers();
  }catch(e){
    if(e.message === 'Session expired') return;
    document.getElementById('emptyState').innerHTML =
      `<h2>Can't reach Waypoint's server</h2><p>${escapeHtml(e.message)}<br><br>Make sure you started the server with <code>npm start</code> and that MONGODB_URI in .env is correct, then reload this page.</p>`;
    showView('empty');
    hideAuthScreen();
    return;
  }

  document.getElementById('userDisplayName').textContent = authUser?.userId || '';
  const badge = document.getElementById('userRoleBadge');
  badge.textContent = authUser?.role || '';
  badge.className = 'role-badge ' + (authUser?.role || '');

  document.getElementById('newPlanBtn').className = isAdmin() ? '' : 'hidden';
  document.getElementById('addRootBtn').className = isAdmin() ? 'top-btn' : 'top-btn hidden';
  document.getElementById('manageUsersBtn').className = isAdmin() ? '' : 'hidden';

  renderSidebar();
  if(prefs.activeId && projects.some(p => p._id === prefs.activeId)){
    renderCanvas();
    showView('canvas');
  } else {
    showView('empty');
  }
  hideAuthScreen();
}

loadAuth();
if(authToken && authUser){
  initApp();
} else {
  showAuthScreen();
}
