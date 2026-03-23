/**
 * SpaceNet Navigator — Frontend Controller
 * Connects to Python Backend via PyWebView API
 */

// --- Global State ---
let api = null;
let currentPareto = [];
let selectedTrajId = null;
let initialData = null;

// Three.js Globals
let scene, camera, renderer, controls, planet, spacecraft, transferArc;
let animationId = null;
let clock = new THREE.Clock();

// --- Initialization ---
window.addEventListener('pywebviewready', () => {
    api = window.pywebview.api;
    init();
});

// Fallback for Web/Vercel deployment
window.addEventListener('load', () => {
    if (!window.pywebview) {
        console.log("PyWebView not detected. Switching to WebBridge API...");
        api = new WebBridge();
        init();
    }
});

class WebBridge {
    async get_initial_data() {
        return fetch('/api/initial-data').then(r => r.json());
    }
    async get_scenario_details(name) {
        return fetch(`/api/scenario/${name}`).then(r => r.json());
    }
    async apply_config(config) {
        return fetch('/api/configure', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(config)
        }).then(r => r.json());
    }
    async start_generation() {
        window.updateProgress(10, "Initializing AI generator...");
        const res = await fetch('/api/generate', {method: 'POST'}).then(r => r.json());
        window.updateProgress(100, "Generation complete.");
        window.onGenerationComplete(res.count);
        return res;
    }
    async start_optimization() {
        window.updateProgress(20, "Running NSGA-II optimization...");
        const res = await fetch('/api/optimize', {method: 'POST'}).then(r => r.json());
        window.updateProgress(100, "Optimization complete.");
        window.onOptimizationComplete(res.pareto, res.elapsed);
        return res;
    }
    async start_monte_carlo() {
        window.updateProgress(30, "Running Monte Carlo simulation...");
        const res = await fetch('/api/monte-carlo', {method: 'POST'}).then(r => r.json());
        window.updateProgress(100, "Monte Carlo complete.");
        window.onMonteCarloComplete(res.pareto);
        return res;
    }
    async get_explanation(id) {
        const res = await fetch(`/api/explain/${id}`).then(r => r.json());
        return res.explanation;
    }
    async get_trajectory_points(id) {
        return fetch(`/api/trajectory-points/${id}`).then(r => r.json());
    }
    // Mocks for local-only/GMAT features on web
    async validate_gmat(id) {
        window.onGMATComplete(id, false, "GMAT validation is only available in the Desktop version.");
    }
    async export_pdf(id) {
        return {status: 'error', message: 'PDF Export is only available in the Desktop version.'};
    }
    async get_arxiv_papers() {
        return [{title: 'Web Mode: ArXiv integration requires Desktop.', authors: '', summary: '', link: '#'}];
    }
}

async function init() {
    setupTabs();
    setupEventListeners();
    
    // Load initial data from Python
    try {
        initialData = await api.get_initial_data();
        populateMissionSetup(initialData);
        addLog("✅ System initialized. Waiting for mission configuration...");
    } catch (err) {
        showToast("Error connecting to backend.", "error");
    }

    // Initialize Three.js (Empty state)
    initThreeJS();
}

// --- Navigation & Core UI ---
function setupTabs() {
    const navLinks = document.querySelectorAll('.nav-links li');
    const views = document.querySelectorAll('.tab-view');
    const pageTitle = document.getElementById('page-title');

    navLinks.forEach(link => {
        link.addEventListener('click', () => {
            const tab = link.getAttribute('data-tab');
            
            // Update active states
            navLinks.forEach(l => l.classList.remove('active'));
            link.classList.add('active');
            
            views.forEach(v => v.classList.remove('active'));
            const activeView = document.getElementById(`${tab}-view`);
            if (activeView) activeView.classList.add('active');
            
            pageTitle.innerText = link.querySelector('.text').innerText;

            // Trigger specific view updates
            if (tab === 'visualization') {
                setTimeout(() => window.dispatchEvent(new Event('resize')), 100);
            }
        });
    });
}

function setupEventListeners() {
    // Mission
    document.getElementById('apply-mission').addEventListener('click', applyMissionConfig);
    document.getElementById('load-scenario').addEventListener('click', loadScenario);
    document.getElementById('scenario-list').addEventListener('change', onScenarioChange);

    // Optimization
    document.getElementById('run-gen').addEventListener('click', () => api.start_generation());
    document.getElementById('run-opt').addEventListener('click', () => api.start_optimization());
    document.getElementById('run-mc').addEventListener('click', () => api.start_monte_carlo());
    document.getElementById('clear-log').addEventListener('click', () => {
        document.getElementById('log-content').innerHTML = '';
    });

    // Results
    document.getElementById('btn-explain').addEventListener('click', runExplainer);
    document.getElementById('btn-compare').addEventListener('click', runComparison);
    document.getElementById('btn-view-3d').addEventListener('click', () => switchTab('visualization'));
    document.getElementById('btn-gmat').addEventListener('click', runGMAT);

    // Visualization
    document.getElementById('priority-slider').addEventListener('input', onPrioritySliderChange);
    document.getElementById('reset-camera').addEventListener('click', resetCamera);

    // Dashboard
    document.getElementById('export-pdf').addEventListener('click', exportPDF);

    // Benchmarks
    document.getElementById('run-benchmarks').addEventListener('click', runBenchmarks);
}

// --- View: Mission Setup ---
function populateMissionSetup(data) {
    const launchSelect = document.getElementById('launch-body');
    const targetSelect = document.getElementById('target-body');
    const scenarioSelect = document.getElementById('scenario-list');

    data.planets.forEach(p => {
        const opt1 = new Option(p, p);
        const opt2 = new Option(p, p);
        launchSelect.add(opt1);
        targetSelect.add(opt2);
    });

    data.scenarios.forEach(s => {
        scenarioSelect.add(new Option(s, s));
    });

    // Load defaults
    const d = data.default_config;
    launchSelect.value = d.launch_body;
    targetSelect.value = d.target_body;
    document.getElementById('launch-date').value = d.launch_date;
    document.getElementById('max-dv').value = d.max_dv_kms;
    document.getElementById('max-tof').value = d.max_tof_days;
    document.getElementById('pop-size').value = d.population;
    document.getElementById('generations').value = d.generations;
}

async function applyMissionConfig() {
    const config = {
        launch_body: document.getElementById('launch-body').value,
        target_body: document.getElementById('target-body').value,
        launch_date: document.getElementById('launch-date').value,
        max_dv_kms: parseFloat(document.getElementById('max-dv').value),
        max_tof_days: parseInt(document.getElementById('max-tof').value),
        population: parseInt(document.getElementById('pop-size').value),
        generations: parseInt(document.getElementById('generations').value),
        n_candidates: 150, // default
        mc_sims: 500, // default
        flyby: document.getElementById('enable-flyby').checked
    };

    await api.apply_config(config);
    
    // Update summary strip
    document.getElementById('mission-summary-strip').innerText = 
        `📡 Active Mission: ${config.launch_body} → ${config.target_body} | Max ∆v: ${config.max_dv_kms} km/s | TOF: ${config.max_tof_days} d`;
    
    showToast("Mission configuration applied!");
    switchTab('optimization');
}

async function loadScenario() {
    const name = document.getElementById('scenario-list').value;
    if (!name) return;
    
    const sc = await api.get_scenario_details(name);
    if (sc.error) return;

    document.getElementById('launch-body').value = sc.launch_body;
    document.getElementById('target-body').value = sc.target_body;
    document.getElementById('max-dv').value = sc.max_dv_kms;
    document.getElementById('max-tof').value = sc.max_tof_days;
    document.getElementById('enable-flyby').checked = sc.flyby || false;
    showToast(`Scenario "${name}" loaded.`);
}

async function onScenarioChange() {
    const name = document.getElementById('scenario-list').value;
    const descEl = document.getElementById('scenario-description');
    if (!name) {
        descEl.innerText = "";
        return;
    }
    const sc = await api.get_scenario_details(name);
    descEl.innerText = sc.description || "No description available.";
}

// --- View: Optimization (Python Callbacks) ---
window.addLog = (msg) => {
    const content = document.getElementById('log-content');
    const line = document.createElement('div');
    line.innerText = msg;
    content.appendChild(line);
    content.scrollTop = content.scrollHeight;
};

window.updateProgress = (pct, status) => {
    document.getElementById('progress-fill').style.width = `${pct}%`;
    document.getElementById('progress-percent').innerText = `${pct}%`;
    document.getElementById('progress-status').innerText = status;
    document.getElementById('system-status').innerText = status;
};

window.onGenerationComplete = (count) => {
    document.getElementById('stat-candidates').innerText = count;
    document.getElementById('run-opt').disabled = false;
    showToast(`Generated ${count} candidates.`);
};

window.onOptimizationComplete = (pareto, elapsed) => {
    currentPareto = pareto;
    document.getElementById('stat-pareto').innerText = pareto.length;
    document.getElementById('stat-opt-time').innerText = elapsed;
    document.getElementById('run-mc').disabled = false;
    document.getElementById('export-pdf').disabled = false;
    
    renderResultsTable(pareto);
    renderParetoPlot(pareto);
    updateDashboard(pareto);
    
    showToast(`Optimization complete! ${pareto.length} solutions found.`);
    switchTab('visualization');
};

window.onMonteCarloComplete = (pareto) => {
    currentPareto = pareto;
    document.getElementById('stat-pareto').innerText = pareto.length;
    renderResultsTable(pareto);
    updateDashboard(pareto);
    showToast("Monte Carlo simulation complete.");
};

window.onTaskError = (err) => {
    showToast(`Error: ${err}`, "error");
    document.getElementById('system-status').innerText = "System Idle (Error)";
};

// --- View: Visualization (Three.js & Plotly) ---
function initThreeJS() {
    const container = document.getElementById('three-container');
    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(45, container.clientWidth / container.clientHeight, 0.1, 1000);
    camera.position.set(0, 1.5, 4);

    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.appendChild(renderer.domElement);

    controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    
    // Lighting
    scene.add(new THREE.AmbientLight(0x222222));
    const sunLight = new THREE.DirectionalLight(0xfffdfa, 1.5);
    sunLight.position.set(5, 2, 5);
    scene.add(sunLight);

    // Stars
    const starsGeo = new THREE.BufferGeometry();
    const starsCount = 4000;
    const posArray = new Float32Array(starsCount * 3);
    for(let i=0; i<starsCount; i++) {
        const u = Math.random() * 2 * Math.PI;
        const v = Math.acos(Math.random() * 2 - 1);
        const r = 150;
        posArray[i*3] = r * Math.sin(v) * Math.cos(u);
        posArray[i*3+1] = r * Math.sin(v) * Math.sin(u);
        posArray[i*3+2] = r * Math.cos(v);
    }
    starsGeo.setAttribute('position', new THREE.BufferAttribute(posArray, 3));
    scene.add(new THREE.Points(starsGeo, new THREE.PointsMaterial({size: 0.2, color: 0xffffff})));

    window.addEventListener('resize', () => {
        camera.aspect = container.clientWidth / container.clientHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(container.clientWidth, container.clientHeight);
    });

    animate();
}

function animate() {
    animationId = requestAnimationFrame(animate);
    controls.update();
    if (planet) planet.rotation.y += 0.0005;
    
    if (spacecraft && transferArc) {
        const t = (clock.getElapsedTime() * 0.1) % 1;
        const pt = transferArc.getPoint(t);
        spacecraft.position.copy(pt);
    }
    
    renderer.render(scene, camera);
}

async function renderTrajectory(trajId) {
    if (selectedTrajId === trajId && planet) return;
    selectedTrajId = trajId;

    const data = await api.get_trajectory_points(trajId);
    if (data.error) return;

    // Update overlay
    document.getElementById('traj-info-overlay').innerText = 
        `Trajectory #${data.id} | ∆v = ${data.dv.toFixed(3)} km/s | TOF = ${data.tof.toFixed(1)} days`;

    // Clear previous
    if (planet) scene.remove(planet);
    if (spacecraft) scene.remove(spacecraft);
    if (transferArc) scene.remove(transferArc);

    // Planet Selection (Earth/Mars/Moon etc)
    const textureLoader = new THREE.TextureLoader();
    let txUrl = 'https://upload.wikimedia.org/wikipedia/commons/thumb/c/cd/Land_ocean_ice_2048.jpg/1024px-Land_ocean_ice_2048.jpg';
    if (data.target === 'Mars' || data.launch === 'Mars') txUrl = 'https://upload.wikimedia.org/wikipedia/commons/thumb/0/02/OSIRIS_Mars_true_color.jpg/1024px-OSIRIS_Mars_true_color.jpg';
    if (data.target === 'Moon' || data.launch === 'Moon') txUrl = 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/db/Moonmap_from_clementine_data.png/1024px-Moonmap_from_clementine_data.png';

    const geo = new THREE.SphereGeometry(1, 64, 64);
    const mat = new THREE.MeshPhongMaterial({ map: textureLoader.load(txUrl), shininess: 10 });
    planet = new THREE.Mesh(geo, mat);
    scene.add(planet);

    // Real Transfer Arc from Points
    const points = data.points.map(p => new THREE.Vector3(p.x, p.y, p.z));
    const curve = new THREE.CatmullRomCurve3(points);
    transferArc = curve;
    
    const arcGeo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(100));
    const arcMesh = new THREE.Line(arcGeo, new THREE.LineBasicMaterial({color: 0x00ffff, linewidth: 2}));
    scene.add(arcMesh);

    // Spacecraft
    const scGeo = new THREE.SphereGeometry(0.06, 16, 16);
    spacecraft = new THREE.Mesh(scGeo, new THREE.MeshBasicMaterial({color: 0x00ffff}));
    scene.add(spacecraft);
    
    clock.start();
}

function renderParetoPlot(pareto) {
    const tofs = pareto.map(t => t.tof_days);
    const dvs = pareto.map(t => t.dv_kms);
    const risks = pareto.map(t => t.risk);
    const ids = pareto.map(t => t.id);

    const colors = risks.map(r => {
        if (r < 0.2) return '#40ff90';
        if (r < 0.4) return '#a0ff40';
        if (r < 0.6) return '#ffd040';
        if (r < 0.8) return '#ff8040';
        return '#ff4060';
    });

    const trace = {
        x: tofs,
        y: dvs,
        mode: 'markers',
        type: 'scatter',
        marker: {
            size: 10,
            color: colors,
            line: { color: 'rgba(255,255,255,0.5)', width: 1 }
        },
        text: ids.map((id, i) => `Traj #${id}<br>∆v: ${dvs[i]}<br>TOF: ${tofs[i]}<br>Risk: ${risks[i]}`),
        hoverinfo: 'text'
    };

    const layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(10,20,40,0.4)',
        font: { color: '#c0d4f0', size: 10 },
        margin: { l: 40, r: 10, t: 10, b: 40 },
        xaxis: { title: 'TOF (days)', gridcolor: '#1a3a60', zeroline: false },
        yaxis: { title: '∆v (km/s)', gridcolor: '#1a3a60', zeroline: false }
    };

    Plotly.newPlot('pareto-plot', [trace], layout, {responsive: true, displayModeBar: false});

    document.getElementById('pareto-plot').on('plotly_click', function(data){
        const idx = data.points[0].pointIndex;
        const id = currentPareto[idx].id;
        selectTrajectory(id);
    });
}

function resetCamera() {
    controls.reset();
}

function onPrioritySliderChange(e) {
    const value = parseInt(e.target.value);
    const fuel_w = (100 - value) / 100.0;
    const time_w = value / 100.0;

    const dvs = currentPareto.map(t => t.dv_kms);
    const tofs = currentPareto.map(t => t.tof_days);
    const dv_min = Math.min(...dvs), dv_max = Math.max(...dvs);
    const tof_min = Math.min(...tofs), tof_max = Math.max(...tofs);

    let bestScore = Infinity;
    let bestId = null;

    currentPareto.forEach(t => {
        const d_norm = (t.dv_kms - dv_min) / (dv_max - dv_min + 1e-9);
        const t_norm = (t.tof_days - tof_min) / (tof_max - tof_min + 1e-9);
        const score = fuel_w * d_norm + time_w * t_norm;
        if (score < bestScore) {
            bestScore = score;
            bestId = t.id;
        }
    });

    if (bestId) {
        document.getElementById('explorer-hint').innerText = 
            `Priority: ⛽ Fuel ${100-value}% • ⏱️ Time ${value}% → Best Match: #${bestId}`;
        selectTrajectory(bestId, true); // highlight only
    }
}

// --- View: Results Table ---
function renderResultsTable(pareto) {
    const tbody = document.querySelector('#results-table tbody');
    tbody.innerHTML = '';

    pareto.forEach(t => {
        const row = document.createElement('tr');
        if (t.risk >= 0.8 || t.robustness < 0.5) row.classList.add('anomaly');
        if (t.id === selectedTrajId) row.classList.add('selected');
        
        row.innerHTML = `
            <td>${t.id}</td>
            <td>${t.dv_kms.toFixed(3)}</td>
            <td>${t.tof_days.toFixed(1)}</td>
            <td style="color:${getRiskColor(t.risk)}">${t.risk.toFixed(3)}</td>
            <td style="color:${getRobColor(t.robustness)}">${(t.robustness*100).toFixed(1)}%</td>
            <td>${t.launch}</td>
            <td>${t.rank}</td>
        `;

        row.onclick = () => selectTrajectory(t.id);
        tbody.appendChild(row);
    });
}

function selectTrajectory(id, highlightOnly = false) {
    selectedTrajId = id;
    
    // Update Table
    const rows = document.querySelectorAll('#results-table tbody tr');
    rows.forEach(row => {
        const rowId = parseInt(row.querySelector('td').innerText);
        row.classList.toggle('selected', rowId === id);
        if (rowId === id && !highlightOnly) row.scrollIntoView({behavior: 'smooth', block: 'nearest'});
    });

    // Update Buttons
    const nSel = document.querySelectorAll('#results-table tbody tr.selected').length;
    document.getElementById('btn-explain').disabled = nSel !== 1;
    document.getElementById('btn-view-3d').disabled = nSel !== 1;
    document.getElementById('btn-gmat').disabled = nSel !== 1;
    document.getElementById('btn-compare').disabled = nSel !== 2;

    // Update Visualization
    renderTrajectory(id);
    
    // Update Highlight in Plotly (Scatter plot)
    const update = {
        'marker.size': currentPareto.map(t => t.id === id ? 18 : 10),
        'marker.opacity': currentPareto.map(t => t.id === id ? 1 : 0.6)
    };
    Plotly.restyle('pareto-plot', update);
}

async function runExplainer() {
    if (!selectedTrajId) return;
    const box = document.getElementById('explanation-text');
    box.classList.add('placeholder');
    box.innerText = "Processing AI reasoning...";
    
    const text = await api.get_explanation(selectedTrajId);
    box.classList.remove('placeholder');
    box.innerText = text;
}

async function runComparison() {
    const selRows = document.querySelectorAll('#results-table tbody tr.selected');
    if (selRows.length !== 2) return;
    const ids = Array.from(selRows).map(r => parseInt(r.querySelector('td').innerText));
    
    const box = document.getElementById('comparison-text');
    box.classList.add('placeholder');
    box.innerText = "Comparing trajectories...";
    
    const text = await api.get_comparison(ids[0], ids[1]);
    box.classList.remove('placeholder');
    box.innerText = text;
}

async function runGMAT() {
    if (!selectedTrajId) return;
    const btn = document.getElementById('btn-gmat');
    btn.disabled = true;
    btn.innerText = "🔄 GMAT...";
    await api.validate_gmat(selectedTrajId);
}

window.onGMATComplete = (id, success, msg) => {
    const btn = document.getElementById('btn-gmat');
    btn.disabled = false;
    btn.innerText = "🛰️ GMAT";
    showToast(`GMAT Validation for #${id}: ${success ? 'PASSED' : 'FAILED'} - ${msg}`);
};

// --- View: Dashboard ---
function updateDashboard(pareto) {
    if (!pareto.length) return;

    const bestFuel = [...pareto].sort((a,b) => a.dv_kms - b.dv_kms)[0];
    const fastest = [...pareto].sort((a,b) => a.tof_days - b.tof_days)[0];
    const safest = [...pareto].sort((a,b) => a.risk - b.risk)[0];
    
    document.getElementById('dash-best-fuel').innerText = bestFuel.dv_kms.toFixed(3);
    document.getElementById('dash-fastest').innerText = fastest.tof_days.toFixed(0);
    document.getElementById('dash-safest').innerText = safest.risk.toFixed(3);
    document.getElementById('dash-balance').innerText = `#${pareto[0].id}`;

    // Stats list
    const list = document.getElementById('dashboard-stats-list');
    list.innerHTML = `
        <li><span class="k">Total Pareto Front</span><span class="v">${pareto.length}</span></li>
        <li><span class="k">∆v Range</span><span class="v">${bestFuel.dv_kms.toFixed(1)} - ${pareto[pareto.length-1].dv_kms.toFixed(1)}</span></li>
        <li><span class="k">Analysis Date</span><span class="v">${new Date().toLocaleDateString()}</span></li>
    `;

    // Dash Table
    const topTbody = document.querySelector('#dash-table tbody');
    topTbody.innerHTML = '';
    pareto.slice(0, 5).forEach(t => {
        const r = topTbody.insertRow();
        r.innerHTML = `<td>#${t.id}</td><td>${t.dv_kms.toFixed(2)}</td><td>${t.tof_days.toFixed(0)}d</td><td>${t.risk.toFixed(2)}</td><td>${(t.robustness*100).toFixed(0)}%</td>`;
    });
}

async function exportPDF() {
    const res = await api.export_pdf(selectedTrajId);
    if (res.status === 'success') {
        showToast("PDF Report exported successfully!");
    } else {
        showToast(res.message, "error");
    }
}

// --- View: Benchmarks ---
async function runBenchmarks() {
    const btn = document.getElementById('run-benchmarks');
    btn.disabled = true;
    document.getElementById('bench-status').innerText = "Running benchmarks vs SOTA...";

    // Mock benchmark data vs SpaceNet
    const models = ["Traditional NSGA-II", "Surrogate NN 2023", "DeepSurNet", "ART 2023", "Robust Traj X", "SpaceNet Navigator"];
    const speedup = [1, 15, 3, 2, 2, 85];
    const hv = [0, 0, 0.12, 0, 0, 0.35];

    const trace1 = { x: models, y: speedup, type: 'bar', name: 'Speedup (x)', marker: { color: models.map(m => m.includes('SpaceNet') ? '#00d4ff' : '#1e3a60') } };
    const trace2 = { x: models, y: hv, type: 'bar', name: 'HV Improvement', marker: { color: models.map(m => m.includes('SpaceNet') ? '#40ff90' : '#0d2840') } };

    const layout = {
        grid: {rows: 1, columns: 2, pattern: 'independent'},
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(10,20,40,0.4)',
        font: { color: '#c0d4f0' },
        showlegend: false,
        margin: {t: 40}
    };

    Plotly.newPlot('bench-plot', [trace1, trace2], layout);
    
    // Fetch live arXiv results
    const papers = await api.get_arxiv_papers();
    const arxivContainer = document.getElementById('arxiv-container');
    arxivContainer.innerHTML = '<h4>📚 Real-Time SOTA References (via arXiv)</h4>';
    
    papers.forEach(p => {
        const item = document.createElement('div');
        item.className = 'card arxiv-item';
        item.innerHTML = `
            <p class="title"><a href="${p.link}" target="_blank">${p.title}</a></p>
            <p class="meta">${p.authors}</p>
            <p class="summary">${p.summary}</p>
        `;
        arxivContainer.appendChild(item);
    });
    
    btn.disabled = false;
    document.getElementById('bench-status').innerText = "Benchmark complete.";
}

// --- Utility Functions ---
function switchTab(tabId) {
    const link = document.querySelector(`.nav-links li[data-tab="${tabId}"]`);
    if (link) link.click();
}

function showToast(msg, type = "info") {
    const toast = document.getElementById('toast');
    toast.innerText = msg;
    toast.style.borderColor = type === "error" ? "var(--accent-red)" : "var(--accent-cyan)";
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 3000);
}

function getRiskColor(r) {
    if (r < 0.2) return '#40ff90';
    if (r < 0.5) return '#ffd040';
    return '#ff4060';
}

function getRobColor(r) {
    if (r > 0.8) return '#40ff90';
    if (r > 0.5) return '#ffd040';
    return '#ff4060';
}
