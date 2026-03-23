import os
import sys
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from typing import List, Dict, Any, Optional
from datetime import datetime, timedelta

# Ensure project root is on path
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from core.trajectory_generator import TrajectoryGenerator
from core.optimizer import NSGAIIOptimizer
from core.monte_carlo import MonteCarloSimulator
from core.explainer import TrajectoryExplainer
from data.planet_data import get_interplanetary_bodies
from data.mission_scenarios import get_scenario_names, get_scenario
import numpy as np

app = FastAPI(title="SpaceNet Navigator API")

# --- Models ---
class MissionConfig(BaseModel):
    launch_body: str
    target_body: str
    launch_date: str
    max_dv_kms: float
    max_tof_days: int
    population: int
    generations: int
    n_candidates: int = 150
    mc_sims: int = 500
    flyby: bool = False

# --- Global State (In-memory, Note: Stateless in Production) ---
cache: Dict[str, Any] = {
    "candidates": [],
    "pareto": [],
    "config": {}
}

generator = TrajectoryGenerator(seed=42)
explainer = TrajectoryExplainer()

@app.get("/api/initial-data")
async def get_initial_data():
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

@app.get("/api/scenario/{name}")
async def get_scenario_details(name: str):
    try:
        return get_scenario(name)
    except Exception as e:
        raise HTTPException(status_code=404, detail=str(e))

@app.post("/api/configure")
async def configure_mission(config: MissionConfig):
    cache["config"] = config.dict()
    return {"status": "success"}

@app.post("/api/generate")
async def generate_candidates():
    cfg = cache.get("config")
    if not cfg:
        raise HTTPException(status_code=400, detail="No mission configured.")
    
    try:
        launch_date = datetime.strptime(cfg["launch_date"], "%Y-%m-%d")
        candidates = generator.generate(
            launch_body=cfg["launch_body"],
            target_body=cfg["target_body"],
            n_candidates=cfg["n_candidates"],
            max_dv_kms=cfg["max_dv_kms"],
            max_tof_days=cfg["max_tof_days"],
            flyby=cfg.get("flyby", False),
            launch_window_start=launch_date,
            launch_window_end=launch_date + timedelta(days=365)
        )
        cache["candidates"] = candidates
        return {"status": "success", "count": len(candidates)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

    candidates = cache.get("candidates")
    cfg = cache.get("config")
    try:
        if not candidates:
             raise HTTPException(status_code=400, detail="Generate candidates first.")
        if not cfg:
             raise HTTPException(status_code=400, detail="No mission configured.")
             
        opt = NSGAIIOptimizer(population_size=int(cfg["population"]), n_generations=int(cfg["generations"]))
        pareto = opt.optimize(candidates)
        cache["pareto"] = pareto
        return {
            "status": "success", 
            "pareto": [t.to_dict() for t in pareto],
            "elapsed": 0.0 # Timing skipped for serverless
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/monte-carlo")
async def run_monte_carlo():
    pareto = cache.get("pareto")
    cfg = cache.get("config")
    if not pareto:
        raise HTTPException(status_code=400, detail="Run optimization first.")
    
    try:
        if not cfg:
            raise HTTPException(status_code=400, detail="No mission configured.")
            
        mc = MonteCarloSimulator(n_simulations=int(cfg["mc_sims"]))
        results = mc.simulate(
            pareto,
            max_dv_kms=float(cfg["max_dv_kms"]),
            max_tof_days=int(cfg["max_tof_days"])
        )
        
        # Update pareto objects in cache
        mc_lookup = {r.trajectory_id: r for r in results}
        for traj in pareto:
            mc_res = mc_lookup.get(traj.id)
            if mc_res:
                traj.robustness = mc_res.robustness
                traj.risk_score = mc_res.mean_risk
        
        # Filter anomalies
        filtered_pareto = [t for t in pareto if t.risk_score < 0.8 and t.robustness >= 0.5]
        cache["pareto"] = filtered_pareto
        
        return {"status": "success", "pareto": [t.to_dict() for t in filtered_pareto]}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/api/explain/{traj_id}")
async def get_explanation(traj_id: int):
    pareto = cache.get("pareto")
    if not pareto:
        raise HTTPException(status_code=400, detail="No trajectories found.")
    
    traj = next((t for t in pareto if t.id == traj_id), None)
    if not traj:
        raise HTTPException(status_code=404, detail="Trajectory not found.")
    
    explainer.set_pareto_front(pareto)
    return {"explanation": explainer.explain(traj)}

@app.get("/api/trajectory-points/{traj_id}")
async def get_trajectory_points(traj_id: int):
    pareto = cache.get("pareto")
    if not pareto:
        raise HTTPException(status_code=400, detail="No trajectories found.")
    
    traj = next((t for t in pareto if t.id == traj_id), None)
    if not traj:
        raise HTTPException(status_code=404, detail="Trajectory not found.")
    
    # Simplified points generation for visualization
    tt = np.linspace(0, 1, 100)
    xx = 1.2 * np.cos(tt * np.pi) + 2.0 * tt
    yy = 1.2 * np.sin(tt * np.pi) * 0.5
    zz = -7.0 * tt
    
    points = []
    for i in range(len(tt)):
        points.append({
            "x": float(xx[i]),
            "y": float(yy[i]),
            "z": float(zz[i])
        })
    
    return {
        "id": traj.id,
        "points": points,
        "launch": traj.launch_body,
        "target": traj.target_body,
        "dv": traj.dv_kms,
        "tof": traj.tof_days
    }
