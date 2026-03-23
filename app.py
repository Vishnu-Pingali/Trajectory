"""
app.py
SpaceNet Navigator — PyWebView Desktop Wrapper
"""

import os
import webview
from bridge import Bridge

def main():
    # 1. Initialize the API Bridge
    api = Bridge()

    # 2. Get the absolute path to the frontend
    # We assume the web/ folder is in the same directory as app.py
    current_dir = os.path.dirname(os.path.abspath(__file__))
    web_index = os.path.join(current_dir, "web", "index.html")

    # 3. Create the window
    window = webview.create_window(
        title="SpaceNet Navigator  —  Multi-Objective Spacecraft Trajectory Synthesis",
        url=web_index,
        js_api=api,
        width=1440,
        height=900,
        min_size=(1280, 780),
        background_color="#0a0e1a"
    )

    # 4. Inject the window instance into the API for callbacks
    api.set_window(window)

    # 5. Start the application
    webview.start(debug=True)

if __name__ == "__main__":
    main()
