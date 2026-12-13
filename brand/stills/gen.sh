M="--model mflux-community/flux2-klein-4b-mflux-q4 --base-model flux2-klein-4b --steps 6"
S="black and white film photograph, high contrast, deep blacks, bright highlights, fine film grain, cinematic"
g(){ mflux-generate-flux2 $M --seed $2 --width $3 --height $4 --output "$1.png" --prompt "$5, $S" ; }
g c1 7 768 960 "Close-up of hands pressing a brass seal stamp into hot wax on an old folded paper document with handwritten lines, coiled rope and a candle beside it on a wooden ship desk, dramatic side light from the left"
g c2 7 768 960 "A black storm signal cone hoisted on a tall wooden signal mast at a harbour station, ropes and pulleys, seen from below against towering storm clouds, rain streaks, gulls"
g c3 7 768 960 "An old ship's logbook lying open on a chart table, handwritten entries in ink, a brass compass and a glowing oil lamp beside it, viewed from above at an angle, lamp light"
g chart 5 896 1024 "An antique nautical chart of a harbour spread on a table, depth soundings, contour lines, a compass rose, a brass divider tool lying on it, soft lamp light from the top right"
g storm 3 1536 640 "Night at sea in a violent storm, huge breaking waves with white foam, a small sailing ship in the right distance, lightning in heavy clouds on the right, the left third of the frame very dark"
g calm 3 1536 640 "Night at sea, perfectly calm water, a bright moon path on the water, a sailing ship at anchor near a distant lighthouse on the right, clear sky full of stars, the left third of the frame dark"
