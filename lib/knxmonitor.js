/* jshint esversion: 6, strict: true, node: true */
/**
 * Everything that deals with receiving telegrams from the bus.
 * Uses callbacks to notify listeners.
 */
'use strict';

var globs;
var knx = require('knx');
var knxd = require('eibd');

//array of registered addresses and their callbacks
var subscriptions = []; 
//check variable to avoid running two listeners
var running;
var monitorConnection;

function groupsocketlisten(opts, callback) {
	var conn = knxd.Connection();
	conn.socketRemote(opts, function(err) {
		if (err) {
			// a fatal error occurred
			globs.log("FATAL: knxd or eibd not reachable");
			throw new Error("Cannot reach knxd or eibd service, please check installation and knx_config.json");
		}
		conn.openGroupSocket(0, callback);
		// in case of connection loss:
		conn.on('close', function() {
			running = false;
			startMonitor(opts);
		});
	});
}


var registerSingleGA = function registerSingleGA (groupAddress, dpt, callback) {
	globs.debug("INFO registerSingleGA "+ groupAddress);
	const useKnxJs = globs.knxconnection === 'knxjs';
	if (useKnxJs) {
		var dp = new knx.Datapoint({ ga: groupAddress, dpt: dpt, autoread: false });
		dp.on('event', function (event, value, src) {
			if (event !== 'GroupValue_Write' && event !== 'GroupValue_Response') {
				globs.debug("Ignoring KNX datapoint event " + event + " for " + groupAddress);
				return;
			}

			if (value === undefined || value === null || (typeof value === "number" && Number.isNaN(value))) {
				globs.debug("Ignoring invalid KNX datapoint value for " + groupAddress + ": " + value);
				return;
			}

			callback(value, src, groupAddress, { event });
		});
		if (monitorConnection) {
			dp.bind(monitorConnection);
		} else {
			subscriptions.push(dp);
		}
	} else {
		subscriptions.push({address: groupAddress, callback: callback });
	}
};

/**
 * public knxmonitor.startMonitor()
 * starts listening for telegrams on KNX bus
 * @param {object} opts - Object of \{host: name-ip, port: port-num\}  KNX parameters
 * 
 */ 
var startMonitor = function startMonitor(opts) {  // using { host: name-ip, port: port-num } options object
	if (!running) {
		running = true;
	} else {
		globs.debug("<< knxd socket listener already running >>");
		return null;
	}

	const useKnxJs = globs.knxconnection === 'knxjs';
	if (useKnxJs) {
		// using knxjs
		var connection = knx.Connection({
			manualConnect: true,
			physAddr: globs.knx_phy_addr || "15.15.15",
			handlers: {
				connected: function() {
					globs.debug('Connected!');
					monitorConnection = connection;
					for (const datapoint of subscriptions.splice(0)) {
						datapoint.bind(monitorConnection);
					}
				}
			}
		});
		connection.Connect();
	} else {
		// using knxd
		globs.debug(">>> knxd groupsocketlisten starting <<<");	
		groupsocketlisten(opts, function(parser) {
			//globs.debug("knxfunctions.read: in callback parser");
			parser.on('write', function(src, dest, type, val){
				// search the registered group addresses
				//globs.debug('recv: Write from '+src+' to '+dest+': '+val+' ['+type+'], listeners:' + subscriptions.length);
				for (var i = 0; i < subscriptions.length; i++) {
					// iterate through all registered addresses
					if (subscriptions[i].address === dest) {
						// found one, notify
						//globs.debug('HIT: Write from '+src+' to '+dest+': '+val+' ['+type+']');
						subscriptions[i].lastValue = {val: val, src: src, dest: dest, date: Date()};
						subscriptions[i].callback(val, src, dest, { event: 'GroupValue_Write' });
					}
				}
			});

			parser.on('response', function(src, dest, type, val) {
				// search the registered group addresses
	//			globs.debug('recv: resp from '+src+' to '+dest+': '+val+' ['+type+']');
				for (var i = 0; i < subscriptions.length; i++) {
					// iterate through all registered addresses
					if (subscriptions[i].address === dest) {
						// found one, notify
	//					globs.debug('HIT: Response from '+src+' to '+dest+': '+val+' ['+type+']');
						subscriptions[i].lastValue = {val: val, src: src, dest: dest, date: Date()};
						subscriptions[i].callback(val, src, dest, { event: 'GroupValue_Response' });
					}
				}

			});
		}); // groupsocketlisten parser
	}
}; //startMonitor


/**
 *  public registerGA(groupAdresses[], dpt, callback(value))
 *  remember to bind your callback to .this if properties of your calling objects are required. 
 *  @param {Array|String} groupAddresses -  (Array of) string(s) for group addresses	
 *  @param {function(val, src, dest, metadata)} callback -  function(value, src, dest) called when a value is sent on the bus
 *  	
 */
var registerGA = function (groupAddresses, dpt, callback) {
	// check if the groupAddresses is an array
	if (groupAddresses.constructor.toString().indexOf("Array") > -1) {
		// handle multiple addresses
		for (var i = 0; i < groupAddresses.length; i++) {
			if (groupAddresses[i] && groupAddresses[i].match(/(\d*\/\d*\/\d*)/)) { // do not bind empty addresses or invalid addresses
				// clean the addresses
				registerSingleGA (groupAddresses[i].match(/(\d*\/\d*\/\d*)/)[0], dpt, callback );
			}
		}
	} else {
		// it's only one
		if (groupAddresses.match(/(\d*\/\d*\/\d*)/)) {
			registerSingleGA (groupAddresses.match(/(\d*\/\d*\/\d*)/)[0], dpt, callback);
		}
	}
//	globs.debug("listeners now: " + subscriptions.length);
};

var setGlobs = function(globsObject) {
	globs = globsObject;
};

module.exports.setGlobs = setGlobs;
module.exports.registerGA = registerGA;
module.exports.startMonitor = startMonitor;
