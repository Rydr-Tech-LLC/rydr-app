(() => {
  const demo = document.querySelector(".bank-demo");
  const art = document.querySelector(".bank-art");
  const replay = demo.querySelector("button");
  const count = demo.querySelector("b");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const segments = Array.from({length:10}, () =>
    demo.querySelector(".bank-steps").appendChild(document.createElement("i")));
  let timer;
  let visible = !("IntersectionObserver" in window);
  let complete = false;
  function reveal() {
    art.classList.toggle("earning", !motion.matches && (!complete || !visible));
    art.classList.toggle("unlocked", !motion.matches && complete && visible);
  }
  function show(n) {
    count.textContent = String(n);
    segments.forEach((item,i)=>item.classList.toggle("filled",i<n));
    complete = n===10;
    reveal();
  }
  function play() {
    clearTimeout(timer);
    replay.hidden = motion.matches;
    const step = n => {
      show(n);
      if (n<10) timer=setTimeout(()=>step(n+1),240);
    };
    step(motion.matches?10:0);
  }
  replay.addEventListener("click",play);
  motion.addEventListener("change",play);
  if ("IntersectionObserver" in window) {
    const artObserver = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        visible = true;
        artObserver.disconnect();
        reveal();
      }
    },{threshold:0.5});
    artObserver.observe(art);
  }
  if ("IntersectionObserver" in window && !motion.matches) {
    replay.hidden=false;
    show(0);
    const observer = new IntersectionObserver(([entry])=>{
      if (entry.isIntersecting) {observer.disconnect();play();}
    },{threshold:0.6});
    observer.observe(demo);
    replay.addEventListener("click",()=>observer.disconnect(),{once:true});
  } else play();
})();
