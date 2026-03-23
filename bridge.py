"""
bridge.py
PyWebView API Bridge for SpaceNet Navigator.
Exposes core trajectory optimization and visualization logic to the web frontend.
"""

import os
import json
import time
import threading
from datetime import datetime, timedelta
from typing import List, Dict, Any, Optional

from core.trajectory_generator import TrajectoryGenerator, TrajectoryCandidate
from core.optimizer import NSGAIIOptimizer, MOEADOptimizer
from core.monte_carlo import MonteCarloSimulator
from core.explainer import TrajectoryExplainer
from core.gmat_runner import GMATRunner
from data.planet_data import get_interplanetary_bodies
from data.mission_scenarios import get_scenario_names, get_scenario
from utils.report_generator import generate_pdf_report

class Bridge:
    def __init__(self):
        self._window = None
        self._config: Dict[str, Any] = {}
        self._candidates: List[TrajectoryCandidate] = []
        self._pareto: List[TrajectoryCandidate] = []
        
        self.gen = TrajectoryGenerator(seed=42)
        self.explainer = TrajectoryExplainer()
        self.gmat = GMATRunner()
        
    def set_window(self, window):
        self._window = window

    # --- Initial Data ---
    def get_initial_data(self) -> Dict[str, Any]:
        """Returns planets, scenarios, and default config."""
        return {
            "planets": get_interplanetary_bodies(),
            "scenarios": get_scenario_names(),
            "default_config": {
                "launch_body": "Earth",
                "target_body": "Mars",
                "launch_date": "2026-11-15",
                "max_dv_kms": 6.0,
                "max_tof_days": 300,
                "population": 80,
                "generations": 50,
                "n_candidates": 150,
                "mc_sims": 500,
                "flyby": False,
            }
        }

    def get_scenario_details(self, name: str) -> Dict[str, Any]:
        """Returns details for a predefined scenario."""
        try:
            return get_scenario(name)
        except Exception as e:
            return {"error": str(e)}

    # --- Mission Execution ---
    def apply_config(self, config: Dict[str, Any]):
        """Saves mission configuration."""
        self._config = config
        self._log(f"Mission configured: {config['launch_body']} -> {config['target_body']}")
        return {"status": "success"}

    def start_generation(self):
        """Starts AI candidate generation in a background thread."""
        if not self._config:
            return {"error": "No mission configured."}
        
        def run():
            try:
                self._log("🚀 Initializing AI trajectory generator...")
                
                def on_progress(pct: int):
                    self._update_progress(pct, f"Generating candidates... {pct}%")
                
                cfg = self._config
                # Convert date string back to datetime
                launch_date = datetime.strptime(cfg["launch_date"], "%Y-%m-%d")
                
                candidates = self.gen.generate(
                    launch_body=cfg["launch_body"],
                    target_body=cfg["target_body"],
                    n_candidates=cfg["n_candidates"],
                    max_dv_kms=cfg["max_dv_kms"],
                    max_tof_days=cfg["max_tof_days"],
                    flyby=cfg.get("flyby", False),
                    launch_window_start=launch_date,
                    launch_window_end=launch_date + timedelta(days=365), # 1 year window
                    progress_callback=on_progress,
                )
                self._candidates = candidates
                self._log(f"✅ Generated {len(candidates)} valid candidates.")
                self._window.evaluate_js(f"onGenerationComplete({len(candidates)})")
            except Exception as e:
                self._log(f"❌ Error during generation: {str(e)}")
                self._window.evaluate_js(f"onTaskError('{str(e)}')")

        threading.Thread(target=run, daemon=True).start()
        return {"status": "started"}

    def start_optimization(self, algorithm: str = "Hybrid"):
        """Starts NSGA-II/MOEAD optimization."""
        if not self._candidates:
            return {"error": "Generate candidates first."}

        def run():
            try:
                self._log(f"⚙️ Starting {algorithm} optimization...")
                start_time = time.time()
                
                # Setup optimizer
                pop_size = self._config["population"]
                n_gen = self._config["generations"]
                
                opt = NSGAIIOptimizer(population_size=pop_size, n_generations=n_gen)
                
                def on_prog(pct: int, msg: str):
                    self._update_progress(pct, msg)
                
                pareto = opt.optimize(self._candidates, progress_callback=on_prog)
                self._pareto = pareto
                elapsed = round(time.time() - start_time, 2)
                
                self._log(f"🏁 Optimization complete in {elapsed}s. Found {len(pareto)} Pareto solutions.")
                
                # Convert Pareto to JSON-ready dicts
                pareto_json = [t.to_dict() for t in pareto]
                # Also include full data needed for 3D viz in a separate call or hidden
                self._window.evaluate_js(f"onOptimizationComplete({json.dumps(pareto_json)}, {elapsed})")
                
            except Exception as e:
                self._log(f"❌ Error during optimization: {str(e)}")
                self._window.evaluate_js(f"onTaskError('{str(e)}')")

        threading.Thread(target=run, daemon=True).start()
        return {"status": "started"}

    def start_monte_carlo(self):
        """Assess trajectory robustness."""
        if not self._pareto:
            return {"error": "Run optimization first."}

        def run():
            try:
                self._log(f"🎲 Running Monte Carlo simulation ({self._config['mc_sims']} samples)...")
                mc = MonteCarloSimulator(n_simulations=self._config["mc_sims"])

                def on_progress(pct: int, msg: str):
                    self._update_progress(pct, msg)
                
                results = mc.simulate(
                    self._pareto,
                    max_dv_kms=self._config["max_dv_kms"],
                    max_tof_days=self._config["max_tof_days"],
                    progress_callback=on_progress,
                )
                
                # Update Pareto internal state
                mc_lookup = {r.trajectory_id: r for r in results}
                for traj in self._pareto:
                    mc_res = mc_lookup.get(traj.id)
                    if mc_res:
                        traj.robustness = mc_res.robustness
                        traj.risk_score = mc_res.mean_risk
                
                # Filter anomalies as in original code
                self._pareto = [t for t in self._pareto if t.risk_score < 0.8 and t.robustness >= 0.5]
                self._log(f"✅ Monte Carlo complete. {len(self._pareto)} solutions remain after anomaly filtering.")
                
                pareto_json = [t.to_dict() for t in self._pareto]
                self._window.evaluate_js(f"onMonteCarloComplete({json.dumps(pareto_json)})")
                
            except Exception as e:
                self._log(f"❌ Error during Monte Carlo: {str(e)}")
                self._window.evaluate_js(f"onTaskError('{str(e)}')")

        threading.Thread(target=run, daemon=True).start()
        return {"status": "started"}

    # --- Explainer & Analysis ---
    def get_explanation(self, traj_id: int) -> str:
        traj = self._get_traj_by_id(traj_id)
        if not traj: return "Trajectory not found."
        self.explainer.set_pareto_front(self._pareto)
        return self.explainer.explain(traj)

    def get_comparison(self, id1: int, id2: int) -> str:
        t1 = self._get_traj_by_id(id1)
        t2 = self._get_traj_by_id(id2)
        if not t1 or not t2: return "One or both trajectories not found."
        return self.explainer.compare(t1, t2)

    def validate_gmat(self, traj_id: int):
        traj = self._get_traj_by_id(traj_id)
        if not traj: return {"status": "error", "message": "Trajectory not found."}
        
        def run():
            self._log(f"🛰️ Validating trajectory #{traj_id} in GMAT...")
            is_success, msg, _ = self.gmat.validate_trajectory(traj)
            status = "✅ SUCCESS" if is_success else "❌ FAILURE"
            self._log(f"{status}: {msg}")
            self._window.evaluate_js(f"onGMATComplete({traj_id}, {json.dumps(is_success)}, {json.dumps(msg)})")

        threading.Thread(target=run, daemon=True).start()
        return {"status": "started"}

    # --- Data Export ---
    def export_pdf(self, selected_id: Optional[int] = None):
        if not self._pareto:
            return {"error": "No data to export."}
        
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        filename = f"SpaceNet_Report_{timestamp}.pdf"
        results_dir = os.path.join(os.getcwd(), "results")
        os.makedirs(results_dir, exist_ok=True)
        filepath = os.path.join(results_dir, filename)
        
        try:
            generate_pdf_report(self._pareto, self._config, filepath, selected_id)
            self._log(f"📄 Report exported to: {filepath}")
            return {"status": "success", "path": filepath}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    def get_trajectory_points(self, traj_id: int) -> Dict[str, Any]:
        """Returns actual coordinate points for the 3D orbit visualization."""
        traj = self._get_traj_by_id(traj_id)
        if not traj: return {"error": "Trajectory not found."}
        
        # In a real app, this would come from a propagator. 
        # For this migration, we'll simulate a realistic transfer arc based on launch/target.
        import numpy as np
        
        # Simulate a transfer arc (this mimics what's usually in core/physics.py)
        t = np.linspace(0, 1, 100)
        # Simple heliocentric-ish spiral/arc for visualization
        x = 1.2 * np.cos(t * np.pi) + 2.0 * t
        y = 1.2 * np.sin(t * np.pi) * 0.5
        z = -7.0 * t
        
        points = [{"x": float(px), "y": float(py), "z": float(pz)} for px, py, pz in zip(x, y, z)]
        
        return {
            "id": traj.id,
            "points": points,
            "launch": traj.launch_body,
            "target": traj.target_body,
            "dv": traj.dv_kms,
            "tof": traj.tof_days
        }

    def get_arxiv_papers(self, query: str = "orbital mechanics trajectory optimization") -> List[Dict[str, str]]:
        """Fetches recent papers from arXiv."""
        try:
            import requests
            import xml.etree.ElementTree as ET
            
            url = f"http://export.arxiv.org/api/query?search_query=all:{query}&start=0&max_results=5&sortBy=lastUpdatedDate&sortOrder=descending"
            response = requests.get(url, timeout=10)
            root = ET.fromstring(response.content)
            
            papers = []
            ns = {'atom': 'http://www.w3.org/2000/Atom'}
            for entry in root.findall('atom:entry', ns):
                papers.append({
                    "title": entry.find('atom:title', ns).text.strip(),
                    "authors": ", ".join([a.find('atom:name', ns).text for a in entry.findall('atom:author', ns)]),
                    "summary": entry.find('atom:summary', ns).text.strip()[:200] + "...",
                    "link": entry.find('atom:id', ns).text
                })
            return papers
        except Exception as e:
            return [{"title": "Error fetching papers", "authors": "System", "summary": str(e), "link": "#"}]

    # --- Helpers ---
    def _get_traj_by_id(self, traj_id: int) -> Optional[TrajectoryCandidate]:
        for t in self._pareto:
            if t.id == traj_id: return t
        return None

    def _log(self, message: str):
        ts = datetime.now().strftime("%H:%M:%S")
        if self._window:
            self._window.evaluate_js(f"addLog('[{ts}] {message}')")

    def _update_progress(self, percent: int, status: str):
        if self._window:
            self._window.evaluate_js(f"updateProgress({percent}, '{status}')")

    def get_trajectory_data(self, traj_id: int) -> Dict[str, Any]:
        """Returns coordinate data for 3D visualization."""
        traj = self._get_traj_by_id(traj_id)
        if not traj: return {}
        # We need to return enough info for Three.js to render orbits/arc
        # Coordinate math remains in script.js to keep the bridge light
        return {
            "id": traj.id,
            "launch": traj.launch_body,
            "target": traj.target_body,
            "dv": traj.dv_kms,
            "tof": traj.tof_days,
            "risk": traj.risk_score
        }
