import "./src/perf";
import { registerRootComponent } from "expo";
import { mark } from "./src/perfExpo";

import "./src/startLoad";
import App from "./App";

mark("appLoaded");
registerRootComponent(App);
mark("registered");
