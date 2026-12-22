function convertGPX() {
    console.log("convertGPX aangeroepen");
    const fileInput = document.getElementById("gpxFile");
    if (!fileInput.files.length) return;

    const file = fileInput.files[0];
    const reader = new FileReader();

    reader.onload = function (e) {
        const parser = new DOMParser();
        const xml = parser.parseFromString(e.target.result, "application/xml");
        const trackPoints = xml.getElementsByTagName("trkpt");
        route.saveHistory();  


        for (let i = 0; i < trackPoints.length; i++) {
            const pt = trackPoints[i];
            const lat = parseFloat(pt.getAttribute("lat"));
            const lon = parseFloat(pt.getAttribute("lon"));
            route.addWaypoint(L.latLng(lat, lon), true);
        }

        route.updatePolylines();
        route.renderList();
        route.updateDistanceDisplay();
        map.fitBounds(route.waypoints.map(w => [w.lat, w.lng]));
    };

    reader.readAsText(file);
}